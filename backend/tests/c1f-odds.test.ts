import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { PrismaClient } from "@prisma/client";
import prisma from "../src/lib/prisma";
import {
  databaseNow,
  lockEvent,
  multiplierHundredths,
  refreshEventOdds,
  settlementOdds,
  updateLockedOdds,
} from "../src/services/oddsService";
import { calculatePredictionResult } from "../src/utils/calculatePredictionResult";

test("table limits, midpoint, interpolation and half-up rounding", () => {
  assert.deepEqual(
    [[0, 0], [0, 10], [10, 10], [1, 2], [13, 20], [133, 200], [4, 10]]
      .map(([count, total]) => multiplierHundredths(count!, total!)),
    [200, 450, 105, 200, 165, 161, 250],
  );
});

test("managed HIT is held with missing odds and uses per-fight half-up rounding once fixed", () => {
  const prediction = { id: 1, fightId: 2, predictedWinnerId: 3, point: 5 };
  const fight = { id: 2, status: "finished", cancelReason: null, winnerId: 3 };
  const held = calculatePredictionResult(prediction, fight, [], null);
  assert.equal(held.result, "NOT_SETTLED");
  assert.equal(held.earnedPoint, null);
  assert.equal(calculatePredictionResult(prediction, fight, [], { supportRate: 95, multiplierHundredths: 105 }).earnedPoint, 5.3);
  assert.equal(calculatePredictionResult(prediction, { ...fight, status: "draw" }, [], null).earnedPoint, 5);
  assert.equal(calculatePredictionResult(prediction, { ...fight, winnerId: 4 }, [], null).earnedPoint, 0);
});

test("SQLite finalization observes committed votes and rejects finalized writes", {
  skip: process.env.C1F_SQLITE_TEST !== "1",
}, async () => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  const other = new PrismaClient();
  try {
    const clock = await databaseNow();
    const deadline = new Date(clock.getTime() + 1500);
    const event = await prisma.event.create({ data: {
      name: "Synthetic", date: new Date(deadline.getTime() + 60_000), deadline, oddsManaged: true,
    } });
    const first = await prisma.fighter.create({ data: { name: "Synthetic A" } });
    const second = await prisma.fighter.create({ data: { name: "Synthetic B" } });
    const fight = await prisma.fight.create({ data: {
      eventId: event.id, fighter1Id: first.id, fighter2Id: second.id,
    } });
    const users = await Promise.all([1, 2, 3].map((id) => prisma.user.create({
      data: { name: `Synthetic ${id}`, email: `synthetic-${id}@example.invalid` },
    })));
    await refreshEventOdds(event.id);
    const initial = await prisma.fightOdds.findUniqueOrThrow({ where: { fightId: fight.id } });
    assert.equal(initial.multiplier1, 200);
    assert.equal(initial.multiplier2, 200);
    await refreshEventOdds(event.id);
    assert.deepEqual(await prisma.fightOdds.findUnique({ where: { fightId: fight.id } }), initial);

    let signalLock!: () => void;
    const locked = new Promise<void>((resolve) => { signalLock = resolve; });
    const writer = other.$transaction(async (tx) => {
      await lockEvent(tx, event.id);
      assert.ok(await databaseNow(tx) < deadline);
      await tx.prediction.createMany({ data: users.map((user, index) => ({
        userId: user.id, fightId: fight.id,
        predictedWinnerId: index === 0 ? first.id : second.id,
        point: [1, 0, 0][index]!,
      })) });
      assert.ok(await databaseNow(tx) < deadline);
      signalLock();
      // Keep the actual SQLite write transaction open across the deadline.
      await setTimeout(Math.max(0, deadline.getTime() - Date.now()) + 350);
    });
    await locked;
    while (Date.now() < deadline.getTime() + 25) await setTimeout(10);
    const competing = refreshEventOdds(event.id);
    const results = await Promise.allSettled([writer, competing]);
    assert.equal(results[0]?.status, "fulfilled");
    // A concurrent attempt may be rejected by SQLite. A normal retry must recover.
    await Promise.all([refreshEventOdds(event.id), refreshEventOdds(event.id)]);

    const finalEvent = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
    assert.ok(finalEvent.oddsFinalizedAt);
    const final = await prisma.fightOdds.findUniqueOrThrow({ where: { fightId: fight.id } });
    assert.deepEqual([final.supporterCount1, final.supporterCount2, final.multiplier1, final.multiplier2], [1, 0, 105, 450]);
    assert.equal(final.updatedAt.getTime(), finalEvent.oddsFinalizedAt.getTime());
    assert.deepEqual(settlementOdds(finalEvent, [{ ...fight, odds: final }])?.(fight.id, first.id), { supportRate: 100, multiplierHundredths: 105 });
    assert.equal(settlementOdds(finalEvent, [{ ...fight, odds: null }])?.(fight.id, first.id), null);
    await assert.rejects(prisma.fightOdds.update({ where: { fightId: fight.id }, data: { multiplier1: 200 } }));
    await assert.rejects(prisma.event.update({ where: { id: event.id }, data: { deadline: new Date(Date.now() + 60_000) } }));
    await updateAgain();
    assert.deepEqual(await prisma.fightOdds.findUnique({ where: { fightId: fight.id } }), final);

    async function updateAgain() {
      await prisma.$transaction(async (tx) => {
        await lockEvent(tx, event.id);
        const latest = await tx.event.findUniqueOrThrow({ where: { id: event.id } });
        await updateLockedOdds(tx, latest, await databaseNow(tx));
      });
    }
  } finally {
    await other.$disconnect();
    await prisma.$disconnect();
  }
});

test("SQLite finalization rolls back the whole event on a failed odds write, then retries", {
  skip: process.env.C1F_SQLITE_TEST !== "1",
}, async () => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  try {
    const now = await databaseNow();
    const deadline = new Date(now.getTime() + 1200);
    const event = await prisma.event.create({ data: {
      name: "Synthetic retry", date: new Date(deadline.getTime() + 60_000), deadline, oddsManaged: true,
    } });
    const first = await prisma.fighter.create({ data: { name: "Retry A" } });
    const second = await prisma.fighter.create({ data: { name: "Retry B" } });
    const fights = [];
    for (let order = 1; order <= 2; order++) {
      fights.push(await prisma.fight.create({ data: {
        eventId: event.id, fighter1Id: first.id, fighter2Id: second.id, fightOrder: order,
      } }));
    }
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER c1f_test_abort_odds BEFORE INSERT ON "FightOdds"
      WHEN NEW."fightId" = ${fights[1]!.id}
      BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END
    `);
    while (await databaseNow() < deadline) await setTimeout(20);
    await assert.rejects(refreshEventOdds(event.id));
    assert.equal(await prisma.fightOdds.count({ where: { fightId: { in: fights.map((fight) => fight.id) } } }), 0);
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).oddsFinalizedAt, null);
    await prisma.$executeRaw`DROP TRIGGER c1f_test_abort_odds`;
    await refreshEventOdds(event.id);
    assert.ok((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).oddsFinalizedAt);
    assert.equal(await prisma.fightOdds.count({ where: { fightId: { in: fights.map((fight) => fight.id) } } }), 2);
  } finally {
    await prisma.$disconnect();
  }
});
