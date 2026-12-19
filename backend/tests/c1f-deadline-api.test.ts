import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { spawn } from "node:child_process";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { databaseNow } from "../src/services/oddsService";
import { hashSessionToken } from "../src/utils/sessionToken";

test("authenticated predictions and settlement on either side of the SQLite deadline", {
  skip: process.env.C1F_LOOPBACK_TEST !== "1",
}, async () => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const token = "synthetic-c1f-session";
    const user = await prisma.user.create({ data: { name: "Synthetic API", email: "api@example.invalid", role: "ADMIN" } });
    await prisma.session.create({ data: { userId: user.id, tokenHash: hashSessionToken(token), expiresAt: new Date(Date.now() + 60_000) } });
    const first = await prisma.fighter.create({ data: { name: "Synthetic API A" } });
    const second = await prisma.fighter.create({ data: { name: "Synthetic API B" } });
    const now = await databaseNow();
    const deadline = new Date(now.getTime() + 2500);
    const event = await prisma.event.create({ data: {
      name: "Synthetic API event", oddsManaged: true, deadline, date: new Date(deadline.getTime() + 60000),
    } });
    const fight = await prisma.fight.create({ data: {
      eventId: event.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: 1,
    } });
    const headers = { cookie: `fp_session=${token}`, origin: "http://localhost:3000", "content-type": "application/json" };
    const predict = (winnerId: number, point: number) => fetch(`${url}/predictions`, {
      method: "POST", headers,
      body: JSON.stringify({ predictions: [{ fightId: fight.id, predictedWinnerId: winnerId, point }] }),
    });
    const initial = await fetch(`${url}/events/${event.id}`).then((res) => res.json());
    assert.equal(initial.matches[0].oddsStatus, "provisional");
    assert.equal(initial.matches[0].odds1, 2);
    const saved = await predict(first.id, 7);
    assert.equal(saved.status, 200, JSON.stringify(await saved.json()));
    const prediction = await prisma.prediction.findFirstOrThrow({ where: { fightId: fight.id } });
    const registered = await fetch(`${url}/fights/${fight.id}/result`, {
      method: "PATCH", headers,
      body: JSON.stringify({ status: "finished", winnerId: first.id, method: "decision" }),
    });
    assert.equal(registered.status, 200, JSON.stringify(await registered.json()));
    const pending = await fetch(`${url}/predictions/${prediction.id}/result`).then((res) => res.json());
    assert.equal(pending.result, "NOT_SETTLED");
    assert.equal(pending.earnedPoint, null);
    const beforeRanking = await fetch(`${url}/rankings`).then((res) => res.json());
    assert.ok(!beforeRanking.targetEvents.some((item: { eventId: number }) => item.eventId === event.id));

    while (await databaseNow() < deadline) await setTimeout(20);
    assert.equal((await predict(second.id, 8)).status, 403);
    const final = await fetch(`${url}/events/${event.id}`).then((res) => res.json());
    assert.equal(final.matches[0].oddsStatus, "finalized");
    assert.equal(final.matches[0].odds1, 1.05);
    assert.equal(final.matches[0].odds2, 4.5);
    const unchanged = await prisma.prediction.findUniqueOrThrow({ where: { id: prediction.id } });
    assert.equal(unchanged.predictedWinnerId, first.id);
    assert.equal(unchanged.point, 7);
    const result = await fetch(`${url}/predictions/${prediction.id}/result`).then((res) => res.json());
    assert.equal(result.result, "HIT");
    assert.equal(result.multiplier, 1.05);
    assert.equal(result.earnedPoint, 7.4);
    const scoreUrl = `${url}/events/${event.id}/users/${user.id}/score`;
    assert.equal((await fetch(scoreUrl).then((res) => res.json())).totalEarnedPoint, 7.4);
    console.log("D10 individual / event / ranking: 7.4");
    const afterRanking = await fetch(`${url}/rankings`).then((res) => res.json());
    assert.equal(afterRanking.rankings.find((entry: { userId: number }) => entry.userId === user.id).totalEarnedPoint, 7.4);

    const excluded = await prisma.fight.create({ data: {
      eventId: event.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: 2, oddsExcluded: true,
    } });
    const afterReplacement = await fetch(`${url}/events/${event.id}`).then((res) => res.json());
    const inactive = afterReplacement.matches.find((match: { id: number }) => match.id === excluded.id);
    assert.deepEqual([inactive.oddsStatus, inactive.predictionAllowed, inactive.odds1], ["excluded", false, null]);
    assert.equal((await fetch(`${url}/predictions`, {
      method: "POST", headers, body: JSON.stringify({
        predictions: [{ fightId: excluded.id, predictedWinnerId: first.id, point: 3 }],
      }),
    })).status, 403);
    assert.equal(await prisma.fightOdds.count({ where: { fightId: excluded.id } }), 0);
    await prisma.fight.update({ where: { id: excluded.id }, data: { status: "cancelled" } });
    console.log("B10 excluded replacement: disabled, no odds row, POST HTTP 403");

    // Inject invalid data only in this disposable database, after testing
    // ordinary finalization and settlement.
    await prisma.$executeRaw`DROP TRIGGER FightOdds_update_valid`;
    await prisma.fightOdds.update({ where: { fightId: fight.id }, data: { fighter1Id: second.id, fighter2Id: first.id } });
    const corrupt = await fetch(`${url}/events/${event.id}`).then((res) => res.json());
    assert.deepEqual([corrupt.matches[0].oddsStatus, corrupt.matches[0].odds1], ["error", null]);
    assert.equal((await fetch(scoreUrl).then((res) => res.json())).totalEarnedPoint, null);
    await prisma.$executeRaw`DROP TRIGGER FightOdds_delete_finalized`;
    await prisma.fightOdds.delete({ where: { fightId: fight.id } });
    assert.equal((await fetch(scoreUrl).then((res) => res.json())).totalEarnedPoint, null);
    const missingRanking = await fetch(`${url}/rankings`).then((res) => res.json());
    assert.ok(!missingRanking.targetEvents.some((item: { eventId: number }) => item.eventId === event.id));
    console.log("C08 C09 missing / mismatched row: null score, excluded ranking, error detail");

    // The real write lock outlives the real SQLite cutoff. Start both HTTP
    // requests while the other Prisma client owns the write transaction.
    const race = await prisma.event.create({ data: {
      name: "Synthetic lock race", oddsManaged: true, deadline: new Date(Date.now() + 60_000),
      date: new Date(Date.now() + 120_000),
    } });
    const raceFight = await prisma.fight.create({ data: {
      eventId: race.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: 1,
    } });
    const cutoffMs = (await databaseNow()).getTime() + 1400;
    await prisma.event.update({ where: { id: race.id }, data: { deadline: new Date(cutoffMs) } });
    const holder = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", "-e", `
      const prisma = require("./src/lib/prisma").default;
      const { lockEvent, databaseNow } = require("./src/services/oddsService");
      prisma.$transaction(async (tx) => {
        await lockEvent(tx, ${race.id});
        console.log("locked");
        while ((await databaseNow(tx)).getTime() < ${cutoffMs}) {
          await new Promise(r => setTimeout(r, 15));
        }
        await new Promise(r => setTimeout(r, 120));
      }).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
    `], { stdio: ["ignore", "pipe", "inherit"] });
    const stopped = once(holder, "exit");
    try {
      await Promise.race([once(holder.stdout, "data"), stopped.then(() => { throw Error("lock process exited before acquiring the lock"); })]);
      assert.ok(Date.now() < cutoffMs);
      const submission = fetch(`${url}/predictions`, {
        method: "POST", headers,
        body: JSON.stringify({ predictions: [{ fightId: raceFight.id, predictedWinnerId: first.id, point: 10 }] }),
      });
      while (Date.now() < cutoffMs) await setTimeout(10);
      const finalization = fetch(`${url}/events/${race.id}`);
      assert.equal((await stopped)[0], 0);
      assert.equal((await submission).status, 403);
      assert.ok((await finalization).ok);
      const retried = await fetch(`${url}/events/${race.id}`).then((res) => res.json());
      assert.equal(retried.matches[0].oddsStatus, "finalized");
      assert.equal(await prisma.prediction.count({ where: { fightId: raceFight.id } }), 0);
      console.log("C01 C06: independent Prisma process held SQLite write lock across cutoff, HTTP 403, 0 predictions");
    } finally {
      if (holder.exitCode === null) holder.kill();
      await stopped;
    }

    const late = await prisma.event.create({ data: {
      name: "Synthetic delayed result", oddsManaged: true, deadline: new Date(Date.now() + 600),
      date: new Date(Date.now() + 60_000),
    } });
    const lateFight = await prisma.fight.create({ data: {
      eventId: late.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: 1,
    } });
    await prisma.prediction.create({ data: {
      fightId: lateFight.id, userId: user.id, predictedWinnerId: first.id, point: 33,
    } });
    while (await databaseNow() < late.deadline) await setTimeout(15);
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: late.id } })).oddsFinalizedAt, null);
    assert.equal((await fetch(`${url}/fights/${lateFight.id}/result`, {
      method: "PATCH", headers,
      body: JSON.stringify({ status: "finished", winnerId: first.id, method: "decision" }),
    })).status, 200);
    const captured = await prisma.fightOdds.findUniqueOrThrow({ where: { fightId: lateFight.id } });
    assert.deepEqual([captured.supporterCount1, captured.multiplier1], [1, 105]);
    console.log("C10 delayed result registration: finalized original card at 1.05 from one pre-cutoff prediction");

    // Keep the first SQL statement busy long enough to cross the actual
    // SQLite deadline. The SQL trigger consumes time only, without writing
    // or substituting the deadline. The second conditional INSERT must fail.
    const timed = await prisma.event.create({ data: {
      name: "Synthetic timed batch", oddsManaged: true, deadline: new Date(Date.now() + 60_000),
      date: new Date(Date.now() + 120_000),
    } });
    const timedFights = [];
    for (let order = 1; order <= 2; order++) {
      timedFights.push(await prisma.fight.create({ data: {
        eventId: timed.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: order,
      } }));
    }
    const workload = (iterations: number) => `
      WITH RECURSIVE work(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM work WHERE n < ${iterations})
      SELECT max(n) FROM work`;
    const benchStart = performance.now();
    await prisma.$queryRawUnsafe(workload(1_000_000));
    const elapsed = Math.max(1, performance.now() - benchStart);
    const iterations = Math.min(30_000_000, Math.ceil(1_700_000_000 / elapsed));
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER c1f_test_consume_time AFTER INSERT ON "Prediction"
      WHEN NEW."fightId" = ${timedFights[0]!.id}
      BEGIN SELECT (${workload(iterations)}); END
    `);
    const cutoff = new Date((await databaseNow()).getTime() + 650);
    await prisma.event.update({ where: { id: timed.id }, data: { deadline: cutoff } });
    const started = await databaseNow();
    const timedResponse = await fetch(`${url}/predictions`, {
      method: "POST", headers,
      body: JSON.stringify({ predictions: timedFights.map((item) => ({
        fightId: item.id, predictedWinnerId: first.id, point: 10,
      })) }),
    });
    assert.equal(timedResponse.status, 403);
    assert.ok(started < cutoff && await databaseNow() >= cutoff);
    const apiElapsed = (await databaseNow()).getTime() - started.getTime();
    assert.ok(apiElapsed >= 900, `first SQL statement did not execute the workload: ${apiElapsed}ms`);
    assert.equal(await prisma.prediction.count({ where: { fightId: { in: timedFights.map((item) => item.id) } } }), 0);
    const afterRollback = await fetch(`${url}/events/${timed.id}`).then((res) => res.json());
    assert.deepEqual(afterRollback.matches.map((match: { oddsStatus: string; odds1: number; odds2: number }) =>
      [match.oddsStatus, match.odds1, match.odds2]), [["finalized", 2, 2], ["finalized", 2, 2]]);
    console.log("C02 actual SQLite clock: HTTP 403, both rows rolled back, both fights finalized 2.00/2.00", { apiElapsed });

    // Inject a cutoff after the first INSERT. The HTTP batch must roll back
    // both the first prediction and the test-only deadline change.
    const originalDeadline = new Date(Date.now() + 60_000);
    const batch = await prisma.event.create({ data: {
      name: "Synthetic rollback", oddsManaged: true, deadline: originalDeadline,
      date: new Date(originalDeadline.getTime() + 60_000),
    } });
    const batchFights = [];
    for (let order = 1; order <= 2; order++) {
      batchFights.push(await prisma.fight.create({ data: {
        eventId: batch.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: order,
      } }));
    }
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER c1f_test_cross_deadline AFTER INSERT ON "Prediction"
      WHEN NEW."fightId" = ${batchFights[0]!.id}
      BEGIN
        UPDATE "Event" SET "deadline" = CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER) - 1
        WHERE "id" = ${batch.id};
      END
    `);
    const batchResponse = await fetch(`${url}/predictions`, {
      method: "POST", headers, body: JSON.stringify({
        predictions: batchFights.map((item) => ({ fightId: item.id, predictedWinnerId: first.id, point: 10 })),
      }),
    });
    assert.equal(batchResponse.status, 403);
    assert.equal(await prisma.prediction.count({ where: { fightId: { in: batchFights.map((item) => item.id) } } }), 0);
    assert.deepEqual((await prisma.event.findUniqueOrThrow({ where: { id: batch.id } })).deadline, originalDeadline);

  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await prisma.$disconnect();
  }
});

test("G06 G07: mocked email and synthetic account preserve auth and prediction validation", {
  skip: process.env.C1F_LOOPBACK_TEST !== "1",
}, async (context) => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  const mail: typeof import("../src/services/emailService") = require("../src/services/emailService");
  let token: string | undefined;
  context.mock.method(mail, "sendVerificationEmail", async (message: Parameters<typeof mail.sendVerificationEmail>[0]) => {
    assert.equal(message.to, "auth-check@example.invalid");
    token = message.rawToken;
  });
  let resetToken: string | undefined;
  context.mock.method(mail, "sendPasswordResetEmail", async (message: Parameters<typeof mail.sendPasswordResetEmail>[0]) => {
    assert.equal(message.to, "auth-check@example.invalid");
    resetToken = message.rawToken;
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const json = (path: string, data: unknown, cookie?: string) => fetch(base + path, {
      method: "POST",
      headers: { origin: "http://localhost:3000", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(data),
    });
    const credentials = { email: "auth-check@example.invalid", password: "synthetic-password!" };
    assert.equal((await json("/auth/register", { name: "Synthetic Auth", ...credentials })).status, 200);
    assert.ok(token);
    assert.equal((await json("/auth/verify-email", { token })).status, 200);
    const loggedIn = await json("/auth/login", credentials);
    assert.equal(loggedIn.status, 200);
    const cookie = loggedIn.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    assert.equal((await fetch(base + "/auth/me", { headers: { cookie } })).status, 200);

    const now = await databaseNow();
    const legacy = await prisma.event.create({ data: { name: "Synthetic legacy", date: new Date(now.getTime() + 120_000), deadline: new Date(now.getTime() + 60_000) } });
    const a = await prisma.fighter.create({ data: { name: "Auth A" } });
    const b = await prisma.fighter.create({ data: { name: "Auth B" } });
    const card = await prisma.fight.create({ data: { eventId: legacy.id, fighter1Id: a.id, fighter2Id: b.id } });
    const pendingCard = await prisma.fight.create({ data: { eventId: legacy.id, fighter1Id: a.id } });
    const request = (fightId: number, point: number, session?: string) =>
      json("/predictions", { predictions: [{ fightId, predictedWinnerId: a.id, point }] }, session);
    assert.equal((await request(card.id, 7)).status, 401);
    assert.equal((await request(card.id, 51, cookie)).status, 400);
    assert.equal((await request(pendingCard.id, 7, cookie)).status, 409);
    assert.equal((await request(card.id, 7, cookie)).status, 200);
    const rows = await fetch(base + `/events/${legacy.id}/predictions`, { headers: { cookie } }).then((res) => res.json());
    assert.equal(rows[0].point, 7);
    const managed = await prisma.event.create({ data: {
      name: "Synthetic TBD and VOID", oddsManaged: true, deadline: new Date(now.getTime() + 60_000),
      date: new Date(now.getTime() + 120_000),
    } });
    const tbd = await prisma.fight.create({ data: { eventId: managed.id, fighter1Id: a.id, fightOrder: 1 } });
    assert.equal((await request(tbd.id, 7, cookie)).status, 409);
    const tbdView = await fetch(base + `/events/${managed.id}`).then((res) => res.json());
    assert.deepEqual([tbdView.matches[0].oddsStatus, tbdView.matches[0].predictionAllowed], ["excluded", false]);
    assert.equal(await prisma.fightOdds.count({ where: { fightId: tbd.id } }), 0);
    const oldCard = await prisma.fight.create({ data: {
      eventId: managed.id, fighter1Id: a.id, fighter2Id: b.id,
      status: "cancelled", cancelReason: "REPLACED_BEFORE_DEADLINE",
    } });
    const user = await prisma.user.findUniqueOrThrow({ where: { email: credentials.email } });
    const oldPrediction = await prisma.prediction.create({ data: {
      userId: user.id, point: 50, fightId: oldCard.id, predictedWinnerId: a.id,
    } });
    for (let order = 2; order <= 3; order++) {
      const replacement = await prisma.fight.create({ data: {
        eventId: managed.id, fighter1Id: a.id, fighter2Id: b.id, fightOrder: order,
      } });
      assert.equal((await request(replacement.id, 50, cookie)).status, 200);
    }
    const voidResult = await fetch(base + `/predictions/${oldPrediction.id}/result`).then((res) => res.json());
    assert.deepEqual([voidResult.result, voidResult.earnedPoint], ["VOID", null]);
    console.log("B09 managed TBD: no odds / POST 409; D06 old 50pt VOID, two new 50pt saves both accepted");

    assert.equal((await json("/auth/logout", {}, cookie)).status, 200);
    assert.equal((await fetch(base + "/auth/me", { headers: { cookie } })).status, 401);
    assert.equal((await json("/auth/forgot-password", { email: credentials.email })).status, 200);
    assert.ok(resetToken);
    const newPassword = "another-synthetic-password!";
    assert.equal((await json("/auth/reset-password", { token: resetToken, newPassword })).status, 200);
    assert.equal((await json("/auth/login", credentials)).status, 401);
    assert.equal((await json("/auth/login", { ...credentials, password: newPassword })).status, 200);
    const legacyDetail = await fetch(base + `/events/${legacy.id}`).then((res) => res.json());
    assert.equal(legacyDetail.oddsManaged, false);
    assert.equal(legacyDetail.matches[0].oddsStatus, "legacy");
    const event = await prisma.event.findFirstOrThrow({ where: { name: "Synthetic API event" } });
    const managedDetail = await fetch(base + `/events/${event.id}`).then((res) => res.json());
    assert.equal(managedDetail.oddsManaged, true);
    assert.equal(managedDetail.matches[0].oddsStatus, "error"); // deliberately missing row from C08
    console.log("G12 legacy -> legacy, managed -> error on its deliberately missing row, no fallback");

    // Verify tie-breaking and the cutoff to the three latest settled
    // events with legacy data and deterministic equal refunds.
    const rankUsers = [];
    for (const label of ["Alpha", "Beta", "Gamma", "Delta"]) {
      rankUsers.push(await prisma.user.create({ data: { name: label, email: `rank-${label}@example.invalid` } }));
    }
    const recentIds = [];
    for (const [index, values] of [[10, 10, 10, 9], [8, 8, 7, 10], [2, 2, 3, 1], [50, 0, 0, 0]].entries()) {
      const fixture = await prisma.event.create({ data: {
        name: `Synthetic rank ${index}`, deadline: new Date(now.getTime() - 60_000),
        date: new Date(now.getTime() + (10 - index) * 86_400_000),
      } });
      recentIds.push(fixture.id);
      const rankFight = await prisma.fight.create({ data: {
        eventId: fixture.id, fighter1Id: a.id, fighter2Id: b.id, status: "draw",
      } });
      await prisma.prediction.createMany({ data: rankUsers.map((rankUser, rankIndex) => ({
        userId: rankUser.id, fightId: rankFight.id, predictedWinnerId: a.id, point: values[rankIndex]!,
      })) });
    }
    const ranking = await fetch(base + "/rankings").then((res) => res.json());
    assert.deepEqual(ranking.targetEvents.map((item: { eventId: number }) => item.eventId), recentIds.slice(0, 3));
    assert.deepEqual(ranking.rankings.map((entry: { rank: number; totalEarnedPoint: number }) => [entry.rank, entry.totalEarnedPoint]), [[1, 20], [1, 20], [3, 20], [4, 20]]);
    assert.deepEqual(ranking.rankings.slice(2).map((entry: { name: string }) => entry.name), ["Gamma", "Delta"]);
    console.log("D11 D12: latest three legacy events; four equal totals, ranks 1/1/3/4; latest and second tie-breaks");

    console.log("G06 synthetic register/verify/login/me/logout/reset OK; G07 401/400/409/200, saved point 7");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await prisma.$disconnect();
  }
});
