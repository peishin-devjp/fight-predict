import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { hashPassword } from "../src/utils/password";

test("auth proxy guards the five routes and preserves six limiter policies", {
  skip: process.env.AUTH_PROXY_LOOPBACK_TEST !== "1",
}, async (t) => {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.BACKUP_ENABLED, "false");
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  const server = app.listen(0, "127.0.0.1");
  const secret = randomBytes(32).toString("hex");

  try {
    await once(server, "listening");
    const socket = server.address();
    assert.ok(socket && typeof socket !== "string");
    const url = `http://127.0.0.1:${socket.port}`;
    const post = (path: string, headers: Record<string, string> = {}, body = {}) =>
      fetch(url + "/auth/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const status = async (path: string, headers: Record<string, string> = {}) =>
      (await post(path, headers)).status;
    const proxy = (ip: string) => ({
      "x-auth-proxy-secret": secret,
      "x-auth-client-ip": ip,
    });

    // The explicitly local test environment can use direct connections.
    assert.equal(await status("login"), 400);
    process.env.NODE_ENV = "production";
    assert.equal(await status("login"), 503);
    process.env.AUTH_PROXY_SHARED_SECRET = secret;

    for (const route of ["login", "register", "resend-verification", "forgot-password", "reset-password"]) {
      assert.equal(await status(route), 403);
    }
    assert.equal(await status("LOGIN/"), 403);
    assert.equal(await status("LOGIN/", proxy("192.0.2.1")), 400);
    assert.equal(await status("login", { "x-auth-proxy-secret": secret }), 403);
    assert.equal(await status("login", { "x-auth-proxy-secret": randomBytes(32).toString("hex"), "x-auth-client-ip": "192.0.2.2" }), 403);
    for (const invalid of ["not-an-address", "192.0.2.1, 192.0.2.2", "fe80::1%eth0"]) {
      assert.equal(await status("login", proxy(invalid)), 403);
    }
    assert.equal((await fetch(`${url}/health`)).status, 200);

    t.mock.timers.enable({ apis: ["Date"] });
    try {
      for (const [path, limit, minutes] of [
        ["login", 5, 15], ["register", 5, 60],
        ["forgot-password", 5, 60], ["reset-password", 10, 15],
      ] as const) {
        const ip = proxy("192.0.2.20");
        for (let i = 0; i < limit; i += 1) assert.equal(await status(path, ip), 400);
        assert.equal(await status(path, ip), 429);
        assert.equal(await status(path, proxy("192.0.2.21")), 400);
        t.mock.timers.tick(minutes * 60_000 - 1);
        assert.equal(await status(path, ip), 429);
        t.mock.timers.tick(1);
        assert.equal(await status(path, ip), 400);
      }

      const minute = proxy("192.0.2.30");
      assert.equal(await status("resend-verification", minute), 400);
      assert.equal(await status("resend-verification", minute), 429);
      for (let i = 0; i < 4; i += 1) {
        t.mock.timers.tick(60_000);
        assert.equal(await status("resend-verification", minute), 400);
      }
      t.mock.timers.tick(60_000);
      assert.equal(await status("resend-verification", minute), 429);
      t.mock.timers.tick(55 * 60_000);
      assert.equal(await status("resend-verification", minute), 400);

      assert.equal(await status("resend-verification", proxy("2001:db8:12:1200::1")), 400);
      assert.equal(await status("resend-verification", proxy("2001:db8:12:127f::2")), 429);
      assert.equal(await status("resend-verification", proxy("2001:db8:12:1300::1")), 400);
      assert.equal(await status("resend-verification", proxy("192.0.2.45")), 400);
      assert.equal(await status("resend-verification", proxy("::ffff:c000:22d")), 429);
      assert.equal(await status("resend-verification", proxy("::ffff:192.0.2.45")), 429);
    } finally {
      t.mock.timers.reset();
    }

    const password = "Synthetic-Password-Only";
    const passwordHash = await hashPassword(password);
    const verified = "proxy-verified@example.invalid";
    const unverified = "proxy-unverified@example.invalid";
    await prisma.user.createMany({
      data: [
        { name: "Synthetic", email: verified, passwordHash, emailVerifiedAt: new Date() },
        { name: "Synthetic", email: unverified, passwordHash },
      ],
    });
    const headers = proxy("192.0.2.50");
    for (let i = 0; i < 6; i += 1) {
      const result = await post("login", headers, { email: unverified, password });
      assert.equal(result.status, 401);
      assert.equal((await result.json()).code, "EMAIL_NOT_VERIFIED");
    }
    for (let i = 0; i < 6; i += 1) {
      const result = await post("login", headers, { email: verified, password });
      assert.equal(result.status, 200);
      const cookie = result.headers.get("set-cookie");
      assert.ok(cookie?.startsWith("fp_session=") && cookie.includes("HttpOnly") && cookie.includes("Secure"));
    }
    assert.equal(await status("login", { ...headers, origin: "https://invalid.example" }), 403);
  } finally {
    delete process.env.AUTH_PROXY_SHARED_SECRET;
    process.env.NODE_ENV = "test";
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await prisma.$disconnect();
  }
});
