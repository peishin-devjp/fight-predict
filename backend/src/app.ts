import { PredictionDatabaseBusy, runPredictionTransaction } from "./services/predictionTransaction";
import { databaseNow, lockEvent, oddsEligible, settlementOdds, tryRefreshOdds, updateLockedOdds, validOdds } from "./services/oddsService";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import prisma from "./lib/prisma";
import { calculatePredictionResult } from "./utils/calculatePredictionResult";
import { calculateEventScore } from "./utils/calculateEventScore";
import { normalizeEmail } from "./utils/normalizeEmail";
import { hashPassword, verifyPassword } from "./utils/password";
import {
  generateSessionToken,
  hashSessionToken,
  SESSION_MAX_AGE_MS,
} from "./utils/sessionToken";
import { requireAuth } from "./middleware/requireAuth";
import { requireAdmin } from "./middleware/requireAdmin";
import { validateOrigin } from "./middleware/validateOrigin";
import {
  forgotPasswordRateLimiter,
  loginRateLimiter,
  registerRateLimiter,
  requireAuthProxy,
  resetPasswordRateLimiter,
  verificationResendHourRateLimiter,
  verificationResendMinuteRateLimiter,
} from "./middleware/authRateLimit";
import {
  findValidEmailVerificationToken,
  issueEmailVerificationToken,
} from "./services/emailVerificationService";
import {
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "./services/emailService";
import {
  findValidPasswordResetToken,
  issuePasswordResetToken,
} from "./services/passwordResetService";
import { isEventSettled } from "./utils/isEventSettled";


const MAX_EVENT_POINTS = 100;
const MAX_FIGHT_POINTS = 50;

const app = express();

const trustProxyHops = process.env.TRUST_PROXY_HOPS;

if (process.env.NODE_ENV === "production" && trustProxyHops) {
  const hops = Number(trustProxyHops);

  if (!Number.isInteger(hops) || hops < 1) {
    throw new Error(
      "TRUST_PROXY_HOPS must be a positive integer when configured.",
    );
  }

  app.set("trust proxy", hops);
}

const sendError = (
  res: express.Response,
  status: number,
  message: string
) => {
  return res.status(status).json({
    success: false,
    message,
  });
};

const frontendOrigin =
  process.env.FRONTEND_ORIGIN ??
  "http://localhost:3000";

app.use(
  cors({
    origin: frontendOrigin,
    credentials: true,
  })
);

app.use(express.json());
app.use(cookieParser());
app.use(validateOrigin);


// ==============================
// User registration
// ==============================
app.post("/auth/register", requireAuthProxy, registerRateLimiter, async (req, res) => {
  const { name, email, password } = req.body;

  // 入力値を検証
  if (
    typeof name !== "string" ||
    name.trim().length === 0
  ) {
    return sendError(res, 400, "Name is required");
  }

  if (
    typeof email !== "string" ||
    email.trim().length === 0
  ) {
    return sendError(res, 400, "Email is required");
  }

  if (
    typeof password !== "string" ||
    password.length === 0
  ) {
    return sendError(res, 400, "Password is required");
  }

  if (password.length < 8) {
    return sendError(
      res,
      400,
      "Password must be at least 8 characters"
    );
  }

  // Emailをtrim + lowercaseで正規化
  const normalizedEmail =
    normalizeEmail(email);

  // 同じEmailのUserを確認
  const existingUser =
    await prisma.user.findUnique({
      where: {
        email: normalizedEmail,
      },
    });

  // 未確認UserならUser情報は変更せず、Tokenだけ再発行
  if (
    existingUser &&
    existingUser.emailVerifiedAt === null
  ) {
    const issuedToken =
      await issueEmailVerificationToken(
        prisma,
        existingUser.id
      );

    try {
      await sendVerificationEmail({
        to: existingUser.email,
        rawToken: issuedToken.rawToken,
      });
    } catch (error) {
      console.error(
        "Verification email sending failed"
      );

      return sendError(
        res,
        503,
        "Unable to send verification email"
      );
    }

    return res.status(200).json({
      success: true,
      message:
        "If registration can proceed, a verification email has been sent.",
    });
  }

  // 確認済みUserが存在する場合も存在状況を過剰に漏らさない
  if (existingUser) {
    return res.status(200).json({
      success: true,
      message:
        "If registration can proceed, a verification email has been sent.",
    });
  }

  // PasswordをArgon2idでhash化
  const passwordHash =
    await hashPassword(password);

  // 新規User作成
  const user = await prisma.user.create({
    data: {
      name: name.trim(),
      email: normalizedEmail,
      passwordHash,
    },
    select: {
      id: true,
      name: true,
      email: true,
      emailVerifiedAt: true,
      createdAt: true,
    },
  });

  // Verification Token発行
  const issuedToken =
    await issueEmailVerificationToken(
      prisma,
      user.id
    );

  try {
    await sendVerificationEmail({
      to: user.email,
      rawToken: issuedToken.rawToken,
    });
  } catch (error) {
    console.error(
      "Verification email sending failed"
    );

    return sendError(
      res,
      503,
      "Unable to send verification email"
    );
  }

  return res.status(200).json({
    success: true,
    user,
    message:
      "If registration can proceed, a verification email has been sent.",
  });
});


// ==============================
// Verify email
// ==============================
app.post("/auth/verify-email", async (req, res) => {
  const { token } = req.body;

  // Token入力を検証
  if (
    typeof token !== "string" ||
    token.length === 0
  ) {
    return sendError(
      res,
      400,
      "Verification token is required"
    );
  }

  // raw Tokenをhash化して有効Tokenを検索
  const verificationToken =
    await findValidEmailVerificationToken(
      prisma,
      token
    );

  if (!verificationToken) {
    return sendError(
      res,
      400,
      "Invalid or expired verification token"
    );
  }

  // Email確認済み更新とToken削除を同時に行う
  await prisma.$transaction([
    prisma.user.update({
      where: {
        id: verificationToken.userId,
      },
      data: {
        emailVerifiedAt: new Date(),
      },
    }),

    prisma.emailVerificationToken.delete({
      where: {
        id: verificationToken.id,
      },
    }),
  ]);

  return res.status(200).json({
    success: true,
    message: "Email verified successfully",
  });
});


// ==============================
// パスワード再設定メール送信
// ==============================
app.post(
  "/auth/forgot-password",
  requireAuthProxy,
  forgotPasswordRateLimiter,
  async (req, res) => {
    try {
      const { email } = req.body;

      if (
        typeof email !== "string" ||
        email.trim().length === 0
      ) {
        return sendError(
          res,
          400,
          "Email is required"
        );
      }

      const normalizedEmail =
        normalizeEmail(email);

      const successResponse = {
        success: true,
        message:
          "If the account exists, a password reset email has been sent.",
      };

      const user = await prisma.user.findUnique({
        where: {
          email: normalizedEmail,
        },
      });

      // 未登録Emailでも同じレスポンスを返す
      if (!user) {
        return res.status(200).json(
          successResponse
        );
      }

      const { rawToken } =
        await issuePasswordResetToken(
          prisma,
          user.id
        );

      await sendPasswordResetEmail({
        to: user.email,
        rawToken,
      });

      return res.status(200).json(
        successResponse
      );
    } catch (error) {
      console.error(
        "Error requesting password reset:",
        error
      );

      return res.status(503).json({
        success: false,
        message:
          "Unable to process password reset request",
      });
    }
  }
);


// ==============================
// パスワード再設定
// ==============================
app.post(
  "/auth/reset-password",
  requireAuthProxy,
  resetPasswordRateLimiter,
  async (req, res) => {
    try {
      const { token, newPassword } = req.body;

      // 入力値をBackendで検証
      if (
        typeof token !== "string" ||
        !token ||
        typeof newPassword !== "string" ||
        newPassword.length < 8
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid reset request",
        });
      }

      const resetToken =
        await findValidPasswordResetToken(
          prisma,
          token
        );

      if (!resetToken) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid or expired password reset token",
        });
      }

      const passwordHash =
        await hashPassword(newPassword);

      await prisma.$transaction([
        prisma.user.update({
          where: {
            id: resetToken.userId,
          },
          data: {
            passwordHash,
          },
        }),

        prisma.passwordResetToken.delete({
          where: {
            id: resetToken.id,
          },
        }),

        prisma.session.deleteMany({
          where: {
            userId: resetToken.userId,
          },
        }),
      ]);

      return res.status(200).json({
        success: true,
        message:
          "Password has been reset successfully",
      });
    } catch (error) {
      console.error(
        "Error resetting password:",
        error
      );

      return res.status(500).json({
        success: false,
        message: "Unable to reset password",
      });
    }
  }
);


// ==============================
// User login
// ==============================
app.post("/auth/login", requireAuthProxy, loginRateLimiter, async (req, res) => {
  const { email, password } = req.body;

  // 入力値を検証
  if (
    typeof email !== "string" ||
    email.trim().length === 0
  ) {
    return sendError(res, 400, "Email is required");
  }

  if (
    typeof password !== "string" ||
    password.length === 0
  ) {
    return sendError(res, 400, "Password is required");
  }

  // Emailをtrim + lowercaseで正規化
  const normalizedEmail = normalizeEmail(email);

  // EmailからUserを検索
  const user = await prisma.user.findUnique({
    where: {
      email: normalizedEmail,
    },
  });

  // Userが存在しない場合も通常のログイン失敗として扱う
  if (!user) {
    return sendError(res, 401, "Invalid email or password");
  }

  // Google-only User等、Passwordを持たないUserも通常のログイン失敗
  if (!user.passwordHash) {
    return sendError(res, 401, "Invalid email or password");
  }

  // 保存済みArgon2 hashと入力Passwordを照合
  const isPasswordValid = await verifyPassword(
    user.passwordHash,
    password
  );

  if (!isPasswordValid) {
    return sendError(res, 401, "Invalid email or password");
  }

  // Email未確認Userはログイン不可
  if (user.emailVerifiedAt === null) {
    // Password認証は成功しているためRate Limitの失敗回数には含めない
    res.locals.loginFailureReason = "EMAIL_NOT_VERIFIED";

    return res.status(401).json({
      success: false,
      code: "EMAIL_NOT_VERIFIED",
      message: "Unable to log in",
    });
  }

  // Session Tokenを生成し、DBにはhashのみ保存
  const sessionToken = generateSessionToken();
  const tokenHash = hashSessionToken(sessionToken);
  const expiresAt = new Date(
    Date.now() + SESSION_MAX_AGE_MS
  );

  await prisma.session.create({
    data: {
      tokenHash,
      userId: user.id,
      expiresAt,
    },
  });

  // raw Session TokenはHttpOnly CookieとしてBrowserへ渡す
  res.cookie("fp_session", sessionToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_MS,
  });

  return res.status(200).json({
    success: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerifiedAt: user.emailVerifiedAt,
      createdAt: user.createdAt,
    },
  });
});


// ==============================
// Current authenticated user
// ==============================
app.get("/auth/me", requireAuth, async (_req, res) => {
  const userId = res.locals.userId;

  const user = await prisma.user.findUnique({
    where: {
      id: userId,
    },
    select: {
      id: true,
      name: true,
      email: true,
    },
  });

  if (!user) {
    return sendError(res, 401, "Unauthorized");
  }

  return res.status(200).json({
    success: true,
    user,
  });
});


// ==============================
// Resend verification email
// ==============================
app.post(
  "/auth/resend-verification",
  requireAuthProxy,
  verificationResendMinuteRateLimiter,
  verificationResendHourRateLimiter,
  async (req, res) => {
    const { email } = req.body;

    if (
      typeof email !== "string" ||
      email.trim().length === 0
    ) {
      return sendError(
        res,
        400,
        "Email is required"
      );
    }

    const normalizedEmail =
      normalizeEmail(email);

    const user =
      await prisma.user.findUnique({
        where: {
          email: normalizedEmail,
        },
      });

    const commonResponse = {
      success: true,
      message:
        "If verification is required, a verification email has been sent.",
    };

    // 未登録Email・確認済みUserは同じレスポンス
    if (
      !user ||
      user.emailVerifiedAt !== null
    ) {
      return res
        .status(200)
        .json(commonResponse);
    }

    // 未確認UserのみToken再発行
    const issuedToken =
      await issueEmailVerificationToken(
        prisma,
        user.id
      );

    try {
      await sendVerificationEmail({
        to: user.email,
        rawToken: issuedToken.rawToken,
      });
    } catch (error) {
      console.error(
        "Verification email sending failed"
      );

      return sendError(
        res,
        503,
        "Unable to send verification email"
      );
    }

    return res
      .status(200)
      .json(commonResponse);
  }
);


// ==============================
// User logout
// ==============================
app.post("/auth/logout", async (req, res) => {
  const sessionToken = req.cookies?.fp_session;

  if (
    typeof sessionToken === "string" &&
    sessionToken.length > 0
  ) {
    const tokenHash = hashSessionToken(sessionToken);

    // 現在のCookieに対応するSessionを削除
    await prisma.session.deleteMany({
      where: {
        tokenHash,
      },
    });
  }

  // BrowserのSession Cookieを削除
  res.clearCookie("fp_session", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
  });

  return res.status(200).json({
    success: true,
    message: "Logged out",
  });
});


// ==============================
// API動作確認
// ==============================
app.get("/", (req, res) => {
  res.send("Fight Predict API");
});

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// ==============================
// 大会一覧取得
// ==============================
app.get("/events", async (req, res) => {
  const events = await prisma.event.findMany();

  const eventsWithMainCard = await Promise.all(
    events.map(async (event) => {
      const mainFight = await prisma.fight.findFirst({
        where: {
          eventId: event.id,
        },
        orderBy: {
          id: "asc",
        },
      });

      if (!mainFight) {
        return {
          ...event,
          mainCard: null,
        };
      }

      const fighter1 = await prisma.fighter.findUnique({
        where: {
          id: mainFight.fighter1Id,
        },
      });

      const fighter2 = mainFight.fighter2Id ? await prisma.fighter.findUnique({
        where: {
          id: mainFight.fighter2Id,
        },
      }) : null;

      return {
        ...event,
        mainCard: `${fighter1?.name} vs ${fighter2?.name}`,
      };
    })
  );

  return res.json(eventsWithMainCard);
});


// ==============================
// 大会詳細取得
// ==============================
app.get("/events/:id", async (req, res) => {
  const eventId = Number(req.params.id);

  if (!Number.isSafeInteger(eventId) || eventId <= 0) {
    return sendError(res, 400, "Invalid event ID");
  }
  const refreshed = await tryRefreshOdds(eventId);
  const now = await databaseNow();

  const event = await prisma.event.findUnique({
    where: {
      id: eventId,
    },
  });

  if (!event) {
    return res.status(404).json({
      message: "Event not found",
    });
  }

  const allFights = await prisma.fight.findMany({
    where: {
      eventId: eventId,
    },
    include: { odds: true },
    orderBy: {
      id: "asc",
    },
  });

  // fightOrderが設定された新形式のEventでは、
  // fightOrder=nullの旧カードを現在の大会カードから除外する。
  // 全Fightがnullの既存Eventは、移行互換のため従来どおり表示する。
  const hasOrderedFights = allFights.some(
    (fight) => fight.fightOrder !== null
  );

  const fights = hasOrderedFights
    ? allFights
        .filter((fight) => fight.fightOrder !== null)
        .sort(
          (a, b) =>
            (a.fightOrder as number) - (b.fightOrder as number)
        )
    : allFights;

  const matches = await Promise.all(
    fights.map(async (fight, index) => {
      const fighter1 = await prisma.fighter.findUnique({
        where: {
          id: fight.fighter1Id,
        },
      });

      const fighter2 = fight.fighter2Id ? await prisma.fighter.findUnique({
        where: {
          id: fight.fighter2Id,
        },
      }) : null;

      const row = fight.odds;
      const valid = validOdds(fight, row, event.oddsFinalizedAt);
      const oddsStatus = !event.oddsManaged ? "legacy"
        : !oddsEligible(fight) ? "excluded"
        : event.oddsFinalizedAt ? (valid ? "finalized" : "error")
        : now >= event.deadline ? "pending"
        : !refreshed ? "error"
        : "provisional";
      const showOdds = oddsStatus === "finalized" || oddsStatus === "provisional";

      return {
        id: fight.id,
        fightOrder: fight.fightOrder,
        matchCard: `第${fight.fightOrder ?? index + 1}試合`,
        playerName1: fighter1?.name,
        playerName2: fighter2?.name,
        playerId1: fight.fighter1Id,
        playerId2: fight.fighter2Id,
        oddsStatus,
        predictionAllowed: !fight.oddsExcluded && fight.status === "scheduled" && fight.fighter2Id !== null,
        odds1: oddsStatus === "legacy" ? 1.80 : showOdds ? (valid ? row.multiplier1 / 100 : 2) : null,
        odds2: oddsStatus === "legacy" ? 2.10 : showOdds ? (valid ? row.multiplier2 / 100 : 2) : null,
      };
    }
  ));

  return res.json({
      id: event.id,
      name: event.name,
      date: event.date,
      deadline: event.deadline,
      matches,
    oddsFinalizedAt: event.oddsFinalizedAt,
    oddsManaged: event.oddsManaged,
  });
});


// ==============================
// Prediction保存・更新
// ==============================
app.post("/predictions", requireAuth, async (req, res) => {
  const { predictions } = req.body;
  const userId = res.locals.userId;

  // リクエスト形式を検証
  if (!Array.isArray(predictions) || predictions.length === 0) {
    return res.status(400).json({
      success: false,
      code: "INVALID_PREDICTIONS",
      message: "Predictions must be a non-empty array",
    });
  }

  // 各Predictionの必須項目・型・point範囲を検証
  for (const prediction of predictions) {
    if (
      !prediction ||
      typeof prediction !== "object" ||
      !Number.isInteger(prediction.fightId) ||
      prediction.fightId <= 0
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_FIGHT_ID",
        message: "fightId must be a positive integer",
      });
    }

    if (
      !Number.isInteger(prediction.predictedWinnerId) ||
      prediction.predictedWinnerId <= 0
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PREDICTED_WINNER_ID",
        message: "predictedWinnerId must be a positive integer",
      });
    }

    if (
      !Number.isInteger(prediction.point) ||
      prediction.point < 0 ||
      prediction.point > MAX_FIGHT_POINTS
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_POINT",
        message: `Point must be an integer between 0 and ${MAX_FIGHT_POINTS}`,
      });
    }
  }

  // 同じFightを1リクエスト内で重複指定できないようにする
  const fightIds = predictions.map(
    (prediction: any) => prediction.fightId
  );

  if (new Set(fightIds).size !== fightIds.length) {
    return res.status(400).json({
      success: false,
      code: "DUPLICATE_FIGHT",
      message: "Duplicate fightId is not allowed",
    });
  }

  type PredictionTransactionError = {
    status: number;
    code: string;
    message: string;
  };

  class PredictionSaveError extends Error {
    status: number;
    code: string;

    constructor(error: PredictionTransactionError) {
      super(error.message);
      this.name = "PredictionSaveError";
      this.status = error.status;
      this.code = error.code;
    }
  }

  try {
    const savedPredictions = await runPredictionTransaction(
      async (tx) => {
        // 対象Fightを最初に取得し、Eventを特定する。
        // この取得結果はロック取得後に必ず再取得・再検証する。
        const initialFights = await tx.fight.findMany({
          where: {
            id: {
              in: fightIds,
            },
          },
        });

        if (initialFights.length !== fightIds.length) {
          throw new PredictionSaveError({
            status: 400,
            code: "INVALID_FIGHT",
            message: "Invalid fight",
          });
        }

        const initialEventIds = [
          ...new Set(
            initialFights.map((fight) => fight.eventId)
          ),
        ];

        if (initialEventIds.length !== 1) {
          throw new PredictionSaveError({
            status: 400,
            code: "MULTIPLE_EVENTS",
            message: "Predictions must belong to one event",
          });
        }

        const eventId = initialEventIds[0];

        if (eventId === undefined) {
          throw new PredictionSaveError({
            status: 400,
            code: "EVENT_NOT_FOUND",
            message: "Event not found",
          });
        }

        /*
         * Prisma SQLite の BEGIN IMMEDIATE に加え、対象の Event 行を
         * no-op UPDATE で確認する。以後の状態判定は同じトランザクションで行う。
         */
        const lockCount = await lockEvent(tx, eventId);

        if (lockCount !== 1) {
          throw new PredictionSaveError({
            status: 400,
            code: "EVENT_NOT_FOUND",
            message: "Event not found",
          });
        }

        // write lock取得後の最新Fightを再取得
        const fights = await tx.fight.findMany({
          where: {
            id: {
              in: fightIds,
            },
          },
        });

        if (fights.length !== fightIds.length) {
          throw new PredictionSaveError({
            status: 400,
            code: "INVALID_FIGHT",
            message: "Invalid fight",
          });
        }

        // 最新状態でもすべて同一Eventに属することを確認
        const eventIds = [
          ...new Set(
            fights.map((fight) => fight.eventId)
          ),
        ];

        if (
          eventIds.length !== 1 ||
          eventIds[0] !== eventId
        ) {
          throw new PredictionSaveError({
            status: 400,
            code: "MULTIPLE_EVENTS",
            message: "Predictions must belong to one event",
          });
        }

        // write lock取得後の最新Eventを取得
        const event = await tx.event.findUnique({
          where: {
            id: eventId,
          },
        });

        if (!event) {
          throw new PredictionSaveError({
            status: 400,
            code: "EVENT_NOT_FOUND",
            message: "Event not found",
          });
        }

        /*
         * ここでのdeadline確認は早期エラー判定用。
         * 保存可否の最終判定は各conditional upsert SQL内の
         * SQLite DB clockで行う。
         */
        const deadlineOpenRows =
          await tx.$queryRawUnsafe<{ isOpen: bigint }[]>(
            `
            SELECT
              CASE
                WHEN CAST(
                  unixepoch('now', 'subsec') * 1000
                  AS INTEGER
                ) < ?
                THEN 1
                ELSE 0
              END AS "isOpen"
            `,
            event.deadline.getTime()
          );

        if (event.oddsFinalizedAt || deadlineOpenRows[0]?.isOpen !== BigInt(1)) {
          throw new PredictionSaveError({
            status: 403,
            code: "PREDICTION_DEADLINE_PASSED",
            message: "Prediction deadline has passed",
          });
        }

        // 最新Fight状態でPrediction可能か再検証
        for (const prediction of predictions) {
          const fight = fights.find(
            (fight) => fight.id === prediction.fightId
          );

          if (!fight) {
            throw new PredictionSaveError({
              status: 400,
              code: "INVALID_FIGHT",
              message: "Invalid fight",
            });
          }

          if (fight.status !== "scheduled" || fight.oddsExcluded) {
            throw new PredictionSaveError({
              status: 409,
              code: "FIGHT_NOT_OPEN_FOR_PREDICTION",
              message: "Fight is not open for prediction",
            });
          }

          if (fight.fighter2Id === null) {
            throw new PredictionSaveError({
              status: 409,
              code: "FIGHTER2_NOT_SET",
              message:
                "Prediction is not available until fighter2 is set",
            });
          }

          if (
            prediction.predictedWinnerId !==
              fight.fighter1Id &&
            prediction.predictedWinnerId !==
              fight.fighter2Id
          ) {
            throw new PredictionSaveError({
              status: 400,
              code: "INVALID_PREDICTED_WINNER",
              message:
                "predictedWinnerId must belong to the fight",
            });
          }
        }

        // write lock取得後の最新Event全Fightを取得
        const eventFights = await tx.fight.findMany({
          where: {
            eventId,
          },
        });

        const eventFightIds = eventFights.map(
          (fight) => fight.id
        );

        // write lock取得後の最新Predictionを取得
        const existingPredictions =
          await tx.prediction.findMany({
            where: {
              userId,
              fightId: {
                in: eventFightIds,
              },
            },
          });

        /*
         * 更新後のEvent合計が100pt以内か検証。
         * REPLACED_BEFORE_DEADLINEは従来仕様どおりVOIDとして0pt。
         */
        const mergedPredictions = eventFightIds.map(
          (fightId) => {
            const fight = eventFights.find(
              (fight) => fight.id === fightId
            );

            const isVoidFight =
              fight?.status === "cancelled" &&
              fight.cancelReason ===
                "REPLACED_BEFORE_DEADLINE";

            if (isVoidFight) {
              return {
                fightId,
                point: 0,
              };
            }

            const incomingPrediction =
              predictions.find(
                (prediction: any) =>
                  prediction.fightId === fightId
              );

            if (incomingPrediction) {
              return {
                fightId,
                point: incomingPrediction.point,
              };
            }

            const existingPrediction =
              existingPredictions.find(
                (prediction) =>
                  prediction.fightId === fightId
              );

            return {
              fightId,
              point: existingPrediction?.point ?? 0,
            };
          }
        );

        const totalPoint = mergedPredictions.reduce(
          (sum, prediction) =>
            sum + prediction.point,
          0
        );

        if (totalPoint > MAX_EVENT_POINTS) {
          throw new PredictionSaveError({
            status: 400,
            code: "EVENT_POINT_LIMIT_EXCEEDED",
            message: `Total points exceed ${MAX_EVENT_POINTS}`,
          });
        }

        /*
         * Predictionを1件ずつ条件付きupsert。
         *
         * 最終SQL評価時のSQLite DB clockが
         * 最新Event.deadlineより前の場合だけ保存する。
         *
         * 途中の1件でもdeadline到達により0行となれば例外を投げ、
         * transaction全体をrollbackする。
         */
        for (const prediction of predictions) {
          const savedCount =
            await tx.$executeRawUnsafe(
              `
              INSERT INTO "Prediction"
                (
                  "userId",
                  "fightId",
                  "predictedWinnerId",
                  "point"
                )
              SELECT ?, ?, ?, ?
              WHERE CAST(
                unixepoch('now', 'subsec') * 1000
                AS INTEGER
              ) < (
                SELECT e."deadline"
                FROM "Event" e
                JOIN "Fight" f
                  ON f."eventId" = e."id"
                WHERE
                  f."id" = ?
                  AND e."id" = ?
              )
              ON CONFLICT("userId", "fightId")
              DO UPDATE SET
                "predictedWinnerId" =
                  excluded."predictedWinnerId",
                "point" = excluded."point"
              `,
              userId,
              prediction.fightId,
              prediction.predictedWinnerId,
              prediction.point,
              prediction.fightId,
              eventId
            );

          if (savedCount !== 1) {
            throw new PredictionSaveError({
              status: 403,
              code: "PREDICTION_DEADLINE_PASSED",
              message: "Prediction deadline has passed",
            });
          }
        }

        /*
         * 従来のPrisma upsertと同じAPIレスポンスを維持するため、
         * 保存後Predictionを入力順で取得して返す。
         */
        const savedPredictionRows =
          await tx.prediction.findMany({
            where: {
              userId,
              fightId: {
                in: fightIds,
              },
            },
          });

        const savedPredictionByFightId = new Map(
          savedPredictionRows.map((prediction) => [
            prediction.fightId,
            prediction,
          ])
        );

        const orderedSavedPredictions =
          predictions.map((prediction: any) =>
            savedPredictionByFightId.get(
              prediction.fightId
            )
          );

        if (
          orderedSavedPredictions.some(
            (prediction) => prediction === undefined
          )
        ) {
          throw new Error(
            "Prediction save result could not be reconstructed"
          );
        }

        if (await databaseNow(tx) >= event.deadline) {
          throw new PredictionSaveError({
            status: 403,
            code: "PREDICTION_DEADLINE_PASSED",
            message: "Prediction deadline has passed",
          });
        }
        return orderedSavedPredictions;
      }
    );

    return res.status(200).json({
      success: true,
      message: "Predictions saved",
      result: savedPredictions,
    });
  } catch (error) {
    if (error instanceof PredictionDatabaseBusy) {
      return res.set("Retry-After", "1").status(503).json({
        success: false,
        code: "PREDICTION_DATABASE_BUSY",
        message: "Predictions were not written. Please retry.",
      });
    }

    if (error instanceof PredictionSaveError) {
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }

    throw error;
  }
});


// ==============================
// テストデータ作成用API
// productionではRoute自体を登録しない
// ==============================
if (process.env.NODE_ENV !== "production") {
  app.post("/test-event", async (req, res) => {
    const event = await prisma.event.create({
      data: {
        name: "TEST EVENT",
        date: new Date("2026-09-01T18:00:00"),
        deadline: new Date("2026-09-01T17:00:00"),
      },
    });

    console.log(event);

    return res.status(200).json(event);
  });


  app.post("/test-fighters", async (req, res) => {
    const fighter1 = await prisma.fighter.create({
      data: {
        name: "アレックス・ペレイラ",
      },
    });

    const fighter2 = await prisma.fighter.create({
      data: {
        name: "マゴメド・アンカラエフ",
      },
    });

    return res.status(200).json({
      fighter1,
      fighter2,
    });
  });


  app.post("/test-fight", async (req, res) => {
    const fight = await prisma.fight.create({
      data: {
        eventId: 1,
        fighter1Id: 1,
        fighter2Id: 2,
      },
    });

    return res.status(200).json(fight);
  });


  app.post("/test-fighters-2", async (req, res) => {
    const fighter3 = await prisma.fighter.create({
      data: {
        name: "TEST FIGHTER 3",
      },
    });

    const fighter4 = await prisma.fighter.create({
      data: {
        name: "TEST FIGHTER 4",
      },
    });

    return res.status(200).json({
      fighter3,
      fighter4,
    });
  });


  app.post("/test-fight-2", async (req, res) => {
    const fight = await prisma.fight.create({
      data: {
        eventId: 1,
        fighter1Id: 3,
        fighter2Id: 4,
      },
    });

    return res.status(200).json(fight);
  });
}


// ==============================
// 保存済み予想取得
// ==============================
app.get(
  "/events/:id/predictions",
  requireAuth,
  async (req, res) => {
    const eventId = Number(req.params.id);
    const userId = res.locals.userId;
    const fights = await prisma.fight.findMany({
      where: {
        eventId: eventId,
      },
    });

    const fightIds = fights
      .filter(
        (fight) =>
          !(
            fight.status === "cancelled" &&
            fight.cancelReason === "REPLACED_BEFORE_DEADLINE"
          )
      )
      .map((fight) => fight.id);

    const predictions = await prisma.prediction.findMany({
      where: {
        userId: userId,
        fightId: {
          in: fightIds,
        },
      },
    });

    return res.json(predictions);
  }
);


// ==============================
// Fight result update
// ==============================
app.patch(
  "/fights/:id/result",
  requireAuth,
  requireAdmin,
  async (req, res) => {
    const fightId = Number(req.params.id);

    if (!Number.isInteger(fightId) || fightId <= 0) {
      return sendError(res, 400, "Invalid fight ID");
    }

    const fight = await prisma.fight.findUnique({
      where: {
        id: fightId,
      },
    });

    if (!fight) {
      return sendError(res, 404, "Fight not found");
    }

    const { status, winnerId, method } = req.body;

    const allowedStatuses = ["scheduled", "finished", "draw", "no_contest", "cancelled"];

    if (!allowedStatuses.includes(status)) {
      return sendError(res, 400, "Invalid status");
    }

    if (
      fight.fighter2Id === null &&
      status !== "scheduled" &&
      status !== "cancelled"
    ) {
      return sendError(
        res,
        400,
        "Fight cannot have this status while fighter2 is unset"
      );
    }

    if (status === "finished") {
      if (winnerId == null) {
        return sendError(
          res,
          400,
          "winnerId is required when status is finished"
        );
      }

      if (method !== "decision" && method !== "finish") {
        return sendError(
          res,
          400,
          "method is required when status is finished"
        );
      }

      if (winnerId !== fight.fighter1Id && winnerId !== fight.fighter2Id) {
        return sendError(
          res,
          400,
          "winnerId must be either fighter1Id or fighter2Id"
        );
      }
    }

    if(
      status === "scheduled" ||
      status === "draw" ||
      status === "no_contest" ||
      status === "cancelled"
    ) {
      if (winnerId !== null) {
        return sendError(
          res,
          400,
          "winnerId must be null when status is not finished"
        );
      }
      
      if (method !== null) {
        return sendError(
          res,
          400,
          "method must be null when status is not finished"
        );
      }
    }

    const updatedFight = await prisma.$transaction(async (tx) => {
      await lockEvent(tx, fight.eventId);
      const latest = await tx.fight.findUnique({ where: { id: fightId } });
      if (!latest || latest.fighter1Id !== fight.fighter1Id || latest.fighter2Id !== fight.fighter2Id ||
          latest.status !== fight.status || latest.cancelReason !== fight.cancelReason ||
          latest.winnerId !== fight.winnerId || latest.method !== fight.method) return null;
      if (latest.cancelReason === "REPLACED_BEFORE_DEADLINE" || latest.cancelReason === "REPLACED_AFTER_DEADLINE") return null;
      const event = await tx.event.findUniqueOrThrow({ where: { id: fight.eventId } });
      const now = await databaseNow(tx);
      if (now >= event.deadline) await updateLockedOdds(tx, event, now);
      return tx.fight.update({
        where: { id: fightId },
        data: { status, winnerId: winnerId ?? null, method: method ?? null },
      });
    });
    if (!updatedFight) return sendError(res, 409, "Fight changed or has been replaced");

    return res.status(200).json({
      success: true,
      message: "Fight result updated",
      fight: updatedFight,
    });
  }
);


// ==============================
// Prediction result judgment
// ==============================
app.get("/predictions/:id/result", async (req, res) => {
  const predictionId = Number(req.params.id);

  if (!Number.isInteger(predictionId) || predictionId <= 0) {
    return sendError(res, 400, "Invalid prediction ID");
  }

  // 対象Predictionを取得
  const prediction = await prisma.prediction.findUnique({
    where: {
      id: predictionId,
    },
  });

  if (!prediction) {
    return sendError(res, 404, "Prediction not found");
  }

  await tryRefreshOdds((await prisma.fight.findUniqueOrThrow({
    where: { id: prediction.fightId }, select: { eventId: true },
  })).eventId);

  // 対象Fightを取得
  const fight = await prisma.fight.findUnique({
    include: { event: true, odds: true },
    where: {
      id: prediction.fightId,
    },
  });

  if (!fight) {
    return sendError(res, 404, "Fight not found");
  }

  // 支持率計算用に同じFightのPredictionを取得
  const fightPredictions = await prisma.prediction.findMany({
    where: {
      fightId: fight.id,
    },
  });

  // Prediction単位の結果計算は共通utilityへ委譲
  const predictionResult = calculatePredictionResult(
    prediction,
    fight,
    fightPredictions,
    settlementOdds(fight.event, [fight])?.(fight.id, prediction.predictedWinnerId)
  );

  return res.status(200).json({
    success: true,
    ...predictionResult,
  });
});


// ==============================
// Event score by user
// ==============================
app.get("/events/:eventId/users/:userId/score", async (req, res) => {
  const eventId = Number(req.params.eventId);
  const userId = Number(req.params.userId);

  // URLパラメータを検証
  if (!Number.isInteger(eventId) || eventId <= 0) {
    return sendError(res, 400, "Invalid event ID");
  }

  if (!Number.isInteger(userId) || userId <= 0) {
    return sendError(res, 400, "Invalid user ID");
  }

  await tryRefreshOdds(eventId);

  // Eventの存在確認
  const event = await prisma.event.findUnique({
    where: {
      id: eventId,
    },
  });

  if (!event) {
    return sendError(res, 404, "Event not found");
  }

  // Userの存在確認
  const user = await prisma.user.findUnique({
    where: {
      id: userId,
    },
  });

  if (!user) {
    return sendError(res, 404, "User not found");
  }

  // 対象Eventに含まれるFightを取得
  const eventFights = await prisma.fight.findMany({
    include: { odds: true },
    where: {
      eventId,
    },
  });

  const eventFightIds = eventFights.map((fight) => fight.id);

  // 対象UserがこのEventで行ったPredictionを取得
  const userPredictions = await prisma.prediction.findMany({
    where: {
      userId,
      fightId: {
        in: eventFightIds,
      },
    },
  });

  // 支持率計算用にEvent内の全Predictionを一括取得
  const allEventPredictions = await prisma.prediction.findMany({
    where: {
      fightId: {
        in: eventFightIds,
      },
    },
  });

  // Event単位のUser獲得ポイントを共通処理で計算
  const eventScore = calculateEventScore(
    userPredictions,
    eventFights,
    allEventPredictions,
    settlementOdds(event, eventFights)
  );

  return res.status(200).json({
    success: true,
    eventId,
    userId,
    ...eventScore,
  });
});


// ==============================
// Rankings
// ==============================
type RankingUser = {
  userId: number;
  name: string;
  totalEarnedPoint: number;
  eventScores: {
    eventId: number;
    earnedPoint: number;
  }[];
};

app.get("/rankings", async (_req, res) => {
  // 新しいEventから順に取得
  const events = await prisma.event.findMany({
    orderBy: {
      date: "desc",
    },
  });

  const settledEvents = [];

  // Eventごとに全Fightが確定しているか確認
  for (const listed of events) {
    if (listed.oddsManaged) await tryRefreshOdds(listed.id);
    const event = await prisma.event.findUniqueOrThrow({ where: { id: listed.id } });
    const fights = await prisma.fight.findMany({
      include: { odds: true },
      where: {
        eventId: event.id,
      },
    });

    // Fightが存在しないEventはランキング対象外
    if (fights.length === 0) {
      continue;
    }

    const oddsReady = !event.oddsManaged || (event.oddsFinalizedAt !== null &&
      fights.every((fight) => !oddsEligible(fight) || validOdds(fight, fight.odds, event.oddsFinalizedAt)));
    const isSettled = oddsReady && isEventSettled(fights);

    if (isSettled) {
      settledEvents.push({ ...event, fights });
    }

    // 直近3Eventが見つかった時点で終了
    if (settledEvents.length === 3) {
      break;
    }
  }

  // 同じFightスナップショットで対象判定と精算を行う。
  const targetFights = settledEvents.flatMap((event) => event.fights);

  const targetFightIds = targetFights.map((fight) => fight.id);

  // 対象3Eventのいずれかに参加したUser IDを取得
  const participatingPredictions = await prisma.prediction.findMany({
    where: {
      fightId: {
        in: targetFightIds,
      },
    },
  });

  const voidFightIds = new Set(
    targetFights
      .filter(
        (fight) =>
          fight.status === "cancelled" &&
          fight.cancelReason === "REPLACED_BEFORE_DEADLINE"
      )
      .map((fight) => fight.id)
  );

  const participatingUserIds = [
    ...new Set(
      participatingPredictions
        .filter(
          (prediction) => !voidFightIds.has(prediction.fightId)
        )
        .map((prediction) => prediction.userId)
    ),
  ];

  // ランキング対象Userを取得
  const participatingUsers = await prisma.user.findMany({
    where: {
      id: {
        in: participatingUserIds,
      },
    },
  });

  // Userごとに対象Eventの獲得ポイントを計算
  const rankingUsers: RankingUser[] = [];

  for (const user of participatingUsers) {
    const eventScores = [];

    for (const event of settledEvents) {
      const eventFights = event.fights;

      const eventFightIds = eventFights.map(
        (fight) => fight.id
      );

      // 対象Eventの全Predictionを取得
      const allEventPredictions =
        participatingPredictions.filter(
          (prediction) =>
            eventFightIds.includes(prediction.fightId)
        );

      // 対象UserのPredictionだけを取得
      const userPredictions =
        allEventPredictions.filter(
          (prediction) => prediction.userId === user.id
        );

      // 不参加Eventは0pt
      if (userPredictions.length === 0) {
        eventScores.push({
          eventId: event.id,
          earnedPoint: 0,
        });

        continue;
      }

      // 既存のEvent単位スコア計算を再利用
      const eventScore = calculateEventScore(
        userPredictions,
        eventFights,
        allEventPredictions,
        settlementOdds(event, eventFights)
      );

      if (eventScore.totalEarnedPoint === null) break;
      eventScores.push({
        eventId: event.id,
        earnedPoint: eventScore.totalEarnedPoint,
      });
    }

    if (eventScores.length !== settledEvents.length) continue;

    // 3Event分の獲得ポイントを合計
    const totalEarnedPoint =
      eventScores.reduce(
        (total, eventScore) =>
          total + Math.round(eventScore.earnedPoint * 10),
        0
      ) / 10;

    rankingUsers.push({
      userId: user.id,
      name: user.name,
      totalEarnedPoint,
      eventScores,
    });
  }

  // 合計 → 直近 → 2大会前の順でソート
  rankingUsers.sort((a, b) => {
    // 第1判定：3大会合計
    if (b.totalEarnedPoint !== a.totalEarnedPoint) {
      return b.totalEarnedPoint - a.totalEarnedPoint;
    }

    // 第2判定：直近大会
    const aLatestScore = a.eventScores[0]?.earnedPoint ?? 0;
    const bLatestScore = b.eventScores[0]?.earnedPoint ?? 0;

    if (bLatestScore !== aLatestScore) {
      return bLatestScore - aLatestScore;
    }

    // 第3判定：2大会前
    const aSecondLatestScore =
      a.eventScores[1]?.earnedPoint ?? 0;
    const bSecondLatestScore =
      b.eventScores[1]?.earnedPoint ?? 0;

    if (bSecondLatestScore !== aSecondLatestScore) {
      return bSecondLatestScore - aSecondLatestScore;
    }

    // 合計・直近・2大会前がすべて同じなら同順位
    return 0;
  });

  // 同じスコア構成のUserには同じrankを付与
  type RankingResult = RankingUser & {
    rank: number;
  };

  const rankings: RankingResult[] = [];

  for (let index = 0; index < rankingUsers.length; index++) {
    const user = rankingUsers[index];

    if (!user) {
      continue;
    }

    // 1人目は必ず1位
    if (index === 0) {
      rankings.push({
        rank: 1,
        ...user,
      });

      continue;
    }

    const previousUser = rankingUsers[index - 1];
    const previousRanking = rankings[index - 1];

    if (!previousUser || !previousRanking) {
      continue;
    }

    // 合計・直近・2大会前が同じUserには同じrankを付与
    const isSameRank =
      user.totalEarnedPoint === previousUser.totalEarnedPoint &&
      (user.eventScores[0]?.earnedPoint ?? 0) ===
        (previousUser.eventScores[0]?.earnedPoint ?? 0) &&
      (user.eventScores[1]?.earnedPoint ?? 0) ===
        (previousUser.eventScores[1]?.earnedPoint ?? 0);

    rankings.push({
      rank: isSameRank
        ? previousRanking.rank
        : index + 1,
      ...user,
    });
  }

  return res.status(200).json({
    success: true,
    targetEvents: settledEvents.map((event) => ({
      eventId: event.id,
      name: event.name,
      date: event.date,
    })),
    rankings,
  });
});


export default app;