"use client";

import Link from "next/link";
import {
  useRouter,
  useSearchParams,
} from "next/navigation";
import {
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { apiUrl } from "@/lib/api";

type VerificationStatus =
  | "verifying"
  | "success"
  | "error";

function VerifyEmailContent() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const token = searchParams.get("token");
  const isVerified =
    searchParams.get("verified") === "1";

  const [result, setResult] = useState<"success" | "error" | null>(null);
  const status: VerificationStatus = isVerified
    ? "success"
    : token ? result ?? "verifying" : "error";

  const hasRequested = useRef(false);

  useEffect(() => {
    // 確認済みURL、トークン欠落、StrictModeでのeffect再実行を除外する。
    if (isVerified || !token || hasRequested.current) return;
    hasRequested.current = true;

    const verifyEmail = async () => {
      try {
        const response = await fetch(
          apiUrl("/auth/verify-email"),
          {
            method: "POST",
            headers: {
              "Content-Type":
                "application/json",
            },
            body: JSON.stringify({
              token,
            }),
          }
        );

        if (!response.ok) {
          setResult("error");
          return;
        }

        setResult("success");

        // 確認成功後はURLからraw Tokenを除去
        router.replace(
          "/verify-email?verified=1"
        );
      } catch (error) {
        console.error(
          "Error verifying email:",
          error
        );

        setResult("error");
      }
    };

    verifyEmail();
  }, [isVerified, router, token]);

  return (
    <div className="max-w-md mx-auto p-8">
      <h1 className="text-2xl font-bold mb-6">
        メールアドレス確認
      </h1>

      {status === "verifying" && (
        <p>
          メールアドレスを確認しています...
        </p>
      )}

      {status === "success" && (
        <>
          <p className="mb-4">
            メールアドレスの確認が完了しました。ログインしてください。
          </p>

          <Link
            href="/login"
            className="inline-block rounded bg-black px-4 py-2 text-white"
          >
            ログインへ
          </Link>
        </>
      )}

      {status === "error" && (
        <p className="text-red-600">
          確認リンクが無効または期限切れです。
        </p>
      )}
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-md mx-auto p-8">
          <p>
            メールアドレスを確認しています...
          </p>
        </div>
      }
    >
      <VerifyEmailContent />
    </Suspense>
  );
}
