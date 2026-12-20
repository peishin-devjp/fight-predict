import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { RequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";

function normalizeAddress(address: string): string {
  if (isIP(address) !== 6) return address;
  const hostname = new URL(`http://[${address}]`).hostname;
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(hostname);
  if (!mapped) return address;

  const [, highPart = "", lowPart = ""] = mapped;
  const high = Number.parseInt(highPart, 16);
  const low = Number.parseInt(lowPart, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export const requireAuthProxy: RequestHandler = (req, res, next) => {
  const secret = process.env.AUTH_PROXY_SHARED_SECRET;
  if (!secret && (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")) {
    return next();
  }

  if (!secret || !/^[A-Za-z0-9_-]{32,}$/.test(secret)) {
    res.status(503).json({ success: false, message: "Authentication service unavailable" });
    return;
  }

  const supplied = req.get("x-auth-proxy-secret");
  const address = req.get("x-auth-client-ip");
  if (!supplied || !/^[A-Za-z0-9_-]+$/.test(supplied) ||
      supplied.length !== secret.length ||
      !timingSafeEqual(Buffer.from(secret), Buffer.from(supplied)) ||
      !address || address.includes("%") || !isIP(address)) {
    res.status(403).json({ success: false, message: "Authentication proxy required" });
    return;
  }

  res.locals.authClientIp = normalizeAddress(address);
  next();
};

const authRateLimit = (options: Parameters<typeof rateLimit>[0]) => rateLimit({
  ...options,
  keyGenerator: (req, res) => {
    const address = res.locals.authClientIp ?? req.socket.remoteAddress;
    return address ? ipKeyGenerator(normalizeAddress(address)) : "unknown";
  },
});

const RATE_LIMIT_MESSAGE = {
  success: false,
  message:
    "Too many requests. Please try again later.",
};

// Login：認証失敗5回 / 15分
export const loginRateLimiter = authRateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,

  // EMAIL_NOT_VERIFIEDはPassword認証自体は成功しているため
  // Login失敗回数には含めない
  requestWasSuccessful: (_req, res) => {
    return (
      res.statusCode < 400 ||
      res.locals.loginFailureReason ===
        "EMAIL_NOT_VERIFIED"
    );
  },

  message: RATE_LIMIT_MESSAGE,
});

// Register：全試行5回 / 1時間
export const registerRateLimiter = authRateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: RATE_LIMIT_MESSAGE,
});

// Verification resend：全試行1回 / 1分
export const verificationResendMinuteRateLimiter =
  authRateLimit({
    windowMs: 60 * 1000,
    limit: 1,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: RATE_LIMIT_MESSAGE,
  });

// Verification resend：全試行5回 / 1時間
export const verificationResendHourRateLimiter =
  authRateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: RATE_LIMIT_MESSAGE,
  });

// Forgot Password：全試行5回 / 1時間
export const forgotPasswordRateLimiter = authRateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: RATE_LIMIT_MESSAGE,
});

// Reset Password：全試行10回 / 15分
export const resetPasswordRateLimiter = authRateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: RATE_LIMIT_MESSAGE,
});