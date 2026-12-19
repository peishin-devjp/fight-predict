import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { databaseNow, lockEvent, refreshEventOdds } from "../src/services/oddsService";
import { disconnectPredictionClient, runPredictionTransaction } from "../src/services/predictionTransaction";
import { hashSessionToken } from "../src/utils/sessionToken";

test("prediction admission: competing SQLite writers, cutoff, exhaustion and parallel users", {
  skip: process.env.C1F_LOOPBACK_TEST !== "1",
  timeout: 40_000,
}, async () => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  const server = app.listen(0, "127.0.0.1");
  const other = new PrismaClient();
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const labels = ["c1f-lock-a", "c1f-lock-b"];
    for (const label of labels) {
      const user = await prisma.user.create({ data: { name: label, email: `${label}@example.invalid` } });
      await prisma.session.create({ data: {
        userId: user.id, tokenHash: hashSessionToken(label), expiresAt: new Date(Date.now() + 120_000),
      } });
    }
    const fighter1 = await prisma.fighter.create({ data: { name: "Lock fixture A" } });
    const fighter2 = await prisma.fighter.create({ data: { name: "Lock fixture B" } });

    async function fixture(name: string) {
      const start = await databaseNow();
      const event = await prisma.event.create({ data: {
        name, oddsManaged: true, deadline: new Date(start.getTime() + 30_000), date: new Date(start.getTime() + 60_000),
      } });
      const fights = await Promise.all([1, 2].map((fightOrder) => prisma.fight.create({ data: {
        eventId: event.id, fightOrder, fighter1Id: fighter1.id, fighter2Id: fighter2.id,
      } })));
      const send = (token = labels[0]!) => fetch(url + "/predictions", {
        method: "POST",
        headers: { origin: "http://localhost:3000", cookie: `fp_session=${token}`, "content-type": "application/json" },
        body: JSON.stringify({ predictions: fights.map((fight) => ({
          fightId: fight.id, predictedWinnerId: fighter1.id, point: 7,
        })) }),
      });
      const rows = () => prisma.prediction.count({ where: { fightId: { in: fights.map((fight) => fight.id) } } });
      const changeDeadline = async (ms: number) => {
        const deadline = new Date((await databaseNow()).getTime() + ms);
        await prisma.event.update({ where: { id: event.id }, data: { deadline } });
        return deadline;
      };
      async function finalized(expectedVotes: number) {
        await refreshEventOdds(event.id);
        const snapshot = await prisma.event.findUniqueOrThrow({
          where: { id: event.id }, include: { fights: { include: { odds: true } } },
        });
        const finalAt = snapshot.oddsFinalizedAt;
        assert.ok(finalAt);
        for (const fight of snapshot.fights) {
          assert.equal(fight.odds?.supporterCount1, expectedVotes);
          assert.equal(fight.odds?.supporterCount2, 0);
          assert.equal(fight.odds?.multiplier1, expectedVotes === 0 ? 200 : 105);
          assert.equal(fight.odds?.multiplier2, expectedVotes === 0 ? 200 : 450);
          assert.equal(fight.odds?.updatedAt.getTime(), finalAt.getTime());
        }
      }
      return { event, send, rows, changeDeadline, finalized };
    }

    for (const [name, holder, expires] of [
      ["same prediction client; releases before cutoff", "prediction", false],
      ["same prediction client; releases after cutoff", "prediction", true],
      ["Backend client; releases before cutoff", prisma, false],
      ["Backend client; releases after cutoff", prisma, true],
      ["additional client in same process; releases after cutoff", other, true],
    ] as const) {
      const item = await fixture(name);
      if (expires) await item.changeDeadline(holder === "prediction" ? 190 : 700);
      let signal!: () => void;
      const ready = new Promise<void>((resolve) => { signal = resolve; });
      const hold = async (tx: Prisma.TransactionClient) => {
        await lockEvent(tx, item.event.id);
        signal();
        await setTimeout(holder === "prediction" ? 300 : 1100);
      };
      const writing = holder === "prediction" ? runPredictionTransaction(hold) : holder.$transaction(hold);
      await ready;
      const started = performance.now();
      const response = await item.send();
      const elapsedMs = Math.round(performance.now() - started);
      await writing;
      const body = await response.json();
      assert.equal(response.status, expires ? 403 : 200, JSON.stringify(body));
      if (expires) assert.equal(body.code, "PREDICTION_DEADLINE_PASSED");
      const count = await item.rows();
      assert.equal(count, expires ? 0 : 2);
      if (!expires) await item.changeDeadline(-10);
      await item.finalized(expires ? 0 : 1);
      console.log({ name, status: response.status, elapsedMs,
        rows: count, odds: expires ? [200, 200] : [105, 450] });
    }

    const exhausted = await fixture("independent process; admission exhausted");
    const child = spawn(process.execPath, ["-e", `
      const p = require("./dist/lib/prisma").default;
      const {lockEvent} = require("./dist/services/oddsService");
      p.$transaction(async tx => {
        await lockEvent(tx, ${exhausted.event.id});
        console.log("locked");
        await new Promise(resolve => setTimeout(resolve, 3800));
      }).catch(error => { console.error(error); process.exitCode = 1; }).finally(() => p.$disconnect());
    `], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    try {
      await Promise.race([
        once(child.stdout, "data"),
        exited.then(() => { throw Error("independent lock holder failed"); }),
      ]);
      const started = performance.now();
      const response = await exhausted.send();
      const elapsedMs = Math.round(performance.now() - started);
      assert.equal(response.status, 503, JSON.stringify(await response.clone().json()));
      assert.equal((await response.json()).code, "PREDICTION_DATABASE_BUSY");
      assert.equal(response.headers.get("retry-after"), "1");
      assert.ok(elapsedMs < 3500, `unbounded busy response: ${elapsedMs}ms`);
      assert.equal(await exhausted.rows(), 0);
      assert.equal((await exited)[0], 0);
      assert.equal((await exhausted.send()).status, 200);
      assert.equal(await exhausted.rows(), 2);
      await exhausted.changeDeadline(-10);
      await exhausted.finalized(1);
      console.log({ name: "independent process exhaustion", status: 503, elapsedMs, failedRows: 0,
        retryStatus: 200, retryRows: 2, odds: [105, 450] });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }

    const uncertain = await fixture("error after callback began");
    let calls = 0;
    const injected = new Prisma.PrismaClientKnownRequestError("synthetic P1008 after mutation", {
      code: "P1008", clientVersion: Prisma.prismaVersion.client,
    });
    await assert.rejects(runPredictionTransaction(async (tx) => {
      calls++;
      await tx.event.update({ where: { id: uncertain.event.id }, data: { name: "uncommitted" } });
      throw injected;
    }), (error) => error === injected);
    assert.equal(calls, 1);
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: uncertain.event.id } })).name, "error after callback began");
    console.log({ name: "injected P1008 after mutation", callbacks: calls, mutationPersisted: false });

    const parallel = await fixture("parallel users");
    const started = performance.now();
    const statuses = await Promise.all(labels.map(async (label) => (await parallel.send(label)).status));
    const elapsedMs = Math.round(performance.now() - started);
    assert.deepEqual(statuses, [200, 200]);
    assert.equal(await parallel.rows(), 4);
    await parallel.changeDeadline(-10);
    await parallel.finalized(2);
    console.log({ name: "parallel users", statuses, elapsedMs, rows: 4, odds: [105, 450] });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await Promise.all([prisma.$disconnect(), other.$disconnect(), disconnectPredictionClient()]);
  }
});
