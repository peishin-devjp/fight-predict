import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";

const DEFAULT_BACKEND_URL = "http://localhost:3001";

const PROXIED_AUTH_PATHS = new Set([
  "auth/login",
  "auth/register",
  "auth/resend-verification",
  "auth/forgot-password",
  "auth/reset-password",
]);

function maySendAuthHeaders(base: URL, production: boolean): boolean {
  if ((base.protocol !== "http:" && base.protocol !== "https:") ||
      base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    return false;
  }
  const internal = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.railway\.internal$/.test(base.hostname);
  return internal || (!production && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
}

function getBackendBaseUrl(): string {
  const configuredUrl = process.env.BACKEND_INTERNAL_URL;

  if (!configuredUrl) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "BACKEND_INTERNAL_URL is required in production.",
      );
    }

    return DEFAULT_BACKEND_URL;
  }

  try {
    new URL(configuredUrl);
  } catch {
    throw new Error(
      "BACKEND_INTERNAL_URL must be a valid URL.",
    );
  }

  return configuredUrl.replace(/\/+$/, "");
}

function getBackendUrl(
  request: NextRequest,
  path: string[],
  baseUrl: string,
): string {
  const backendPath = path
    .map((segment) => encodeURIComponent(segment))
    .join("/");

  return `${baseUrl}/${backendPath}${request.nextUrl.search}`;
}

async function proxyRequest(
  request: NextRequest,
  path: string[],
): Promise<NextResponse> {
  const headers = new Headers();

  const contentType = request.headers.get("content-type");
  const cookie = request.headers.get("cookie");
  const origin = request.headers.get("origin");

  if (contentType) {
    headers.set("content-type", contentType);
  }

  if (cookie) {
    headers.set("cookie", cookie);
  }

  if (origin) {
    headers.set("origin", origin);
  }

  const production = process.env.NODE_ENV === "production";
  const protectedRequest = request.method === "POST" &&
    PROXIED_AUTH_PATHS.has(path.join("/").replace(/\/$/, "").toLowerCase());
  const secret = process.env.AUTH_PROXY_SHARED_SECRET;

  const hasBody =
    request.method !== "GET" && request.method !== "HEAD";

  const body = hasBody
    ? await request.arrayBuffer()
    : undefined;

  let backendResponse: Response;

  try {
    const baseUrl = getBackendBaseUrl();
    if (protectedRequest && (production || secret)) {
      if (!secret || !/^[A-Za-z0-9_-]{32,}$/.test(secret) ||
          !maySendAuthHeaders(new URL(baseUrl), production)) {
        return NextResponse.json(
          { success: false, message: "Authentication service unavailable" },
          { status: 503 },
        );
      }

      const address = request.headers.get("x-real-ip");
      if (!address || address.includes("%") || !isIP(address)) {
        return NextResponse.json(
          { success: false, message: "Invalid client address" },
          { status: 403 },
        );
      }
      headers.set("x-auth-proxy-secret", secret);
      headers.set("x-auth-client-ip", address);
    }

    backendResponse = await fetch(
      getBackendUrl(request, path, baseUrl),
      {
        method: request.method,
        headers,
        body,
        redirect: "manual",
        cache: "no-store",
      },
    );
  } catch (error) {
    console.error("Backend proxy request failed:", error);

    return NextResponse.json(
      {
        success: false,
        message: "Backend service unavailable",
      },
      { status: 502 },
    );
  }

  const responseHeaders = new Headers();

  const responseContentType =
    backendResponse.headers.get("content-type");

  if (responseContentType) {
    responseHeaders.set(
      "content-type",
      responseContentType,
    );
  }

  const setCookies = backendResponse.headers.getSetCookie();

  for (const setCookie of setCookies) {
    responseHeaders.append("set-cookie", setCookie);
  }

  const responseBody = await backendResponse.arrayBuffer();

  return new NextResponse(responseBody, {
    status: backendResponse.status,
    headers: responseHeaders,
  });
}

type RouteContext = {
  params: Promise<{
    path: string[];
  }>;
};

async function handleRequest(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  const { path } = await context.params;

  return proxyRequest(request, path);
}

export const GET = handleRequest;
export const POST = handleRequest;
export const PUT = handleRequest;
export const PATCH = handleRequest;
export const DELETE = handleRequest;
