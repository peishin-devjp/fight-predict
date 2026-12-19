import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import prisma from "../src/lib/prisma";
import { databaseNow, lockEvent, multiplierHundredths, refreshEventOdds, startOddsScheduler, settlementOdds, updateLockedOdds } from "../src/services/oddsService";
import { calculatePredictionResult } from "../src/utils/calculatePredictionResult";
import { calculateEventScore } from "../src/utils/calculateEventScore";

for (const [id, first, second, expectedA, expectedB] of [
  ["A01", 0, 0, 200, 200], ["A02", 5, 5, 200, 200], ["A03", 7, 3, 150, 300],
  ["A04", 63, 37, 171, 265], ["A05", 10, 0, 105, 450],
] as const) {
  test(id, () => {
    const actual = [multiplierHundredths(first, first + second), multiplierHundredths(second, first + second)];
    assert.deepEqual(actual, [expectedA, expectedB]);
    console.log(id, actual.join("/"));
  });
}

const prediction = { id: 1, userId: 1, fightId: 1, predictedWinnerId: 1, point: 33 };
const hit = { id: 1, status: "finished", cancelReason: null, winnerId: 1 };
const fixed = { supportRate: 95, multiplierHundredths: 105 };
test("A09 D01 D02 D03 D04 D05 D07 D09", () => {
  assert.equal(calculatePredictionResult(prediction, hit, [], fixed).earnedPoint, 34.7);
  assert.equal(calculatePredictionResult(prediction, { ...hit, winnerId: 2 }, [], fixed).earnedPoint, 0);
  for (const status of ["draw", "no_contest", "cancelled"]) {
    assert.equal(calculatePredictionResult(prediction, { ...hit, status }, [], null).earnedPoint, 33);
  }
  assert.equal(calculatePredictionResult(prediction, { ...hit, status: "cancelled", cancelReason: "REPLACED_AFTER_DEADLINE" }, [], null).earnedPoint, 33);
  const held = calculateEventScore([prediction], [hit], [prediction], () => null);
  assert.deepEqual([held.isSettled, held.totalEarnedPoint, held.predictions[0]?.result], [false, null, "NOT_SETTLED"]);
  console.log("A09=34.7, D02=0, D03/D04/D05/D07=33, D09=null");
});

test("A06 A07 A08 A10 B01–B06 B09 B10 C09 E05 E10", {
  skip: process.env.C1F_SQLITE_TEST !== "1",
}, async () => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  try {
    const now = await databaseNow();
    const deadline = new Date(now.getTime() + 2400);
    const event = await prisma.event.create({ data: {
      name: "Synthetic acceptance", oddsManaged: true, deadline, date: new Date(deadline.getTime() + 60_000),
    } });
    const a = await prisma.fighter.create({ data: { name: "Acceptance A" } });
    const b = await prisma.fighter.create({ data: { name: "Acceptance B" } });
    const card = { eventId: event.id, fighter1Id: a.id, fighter2Id: b.id };
    const active = await prisma.fight.create({ data: card });
    const tbd = await prisma.fight.create({ data: { ...card, fighter2Id: null } });
    const voided = await prisma.fight.create({ data: { ...card, status: "cancelled", cancelReason: "REPLACED_BEFORE_DEADLINE" } });
    await refreshEventOdds(event.id);
    const get = () => prisma.fightOdds.findUniqueOrThrow({ where: { fightId: active.id } });
    const initial = await get();
    assert.deepEqual([initial.multiplier1, initial.multiplier2], [200, 200]);
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).oddsFinalizedAt, null);
    for (const [index, point] of [1, 40, 33, 0].entries()) {
      const user = await prisma.user.create({ data: { name: "Synthetic", email: `accept-${index}@example.invalid` } });
      await prisma.prediction.create({ data: {
        fightId: active.id, userId: user.id, point,
        predictedWinnerId: index < 2 ? a.id : b.id,
      } });
      if (index === 0) await prisma.prediction.create({ data: {
        fightId: voided.id, userId: user.id, point: 20, predictedWinnerId: a.id,
      } });
    }
    async function updateAt(time: Date) {
      await prisma.$transaction(async (tx) => {
        await lockEvent(tx, event.id);
        await updateLockedOdds(tx, await tx.event.findUniqueOrThrow({ where: { id: event.id } }), time);
      });
    }
    // Shift the synthetic last-update timestamp, leaving the real cutoff unchanged.
    const prior = new Date(initial.updatedAt.getTime() - 6 * 60 * 60 * 1000);
    await prisma.event.update({ where: { id: event.id }, data: { oddsUpdatedAt: prior } });
    await updateAt(new Date(initial.updatedAt.getTime() - 1));
    assert.deepEqual(await get(), initial);
    await updateAt(initial.updatedAt);
    const updated = await get();
    assert.deepEqual([updated.supporterCount1, updated.supporterCount2, updated.multiplier1, updated.multiplier2], [2, 1, 160, 283]);
    assert.equal(typeof updated.multiplier1, "number");
    assert.equal(await prisma.fightOdds.count({ where: { fightId: { in: [voided.id, tbd.id] } } }), 0);
    while (await databaseNow() < deadline) await setTimeout(15);
    await refreshEventOdds(event.id);
    const finalized = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
    const row = await get();
    assert.ok(finalized.oddsFinalizedAt);
    assert.equal(row.updatedAt.getTime(), finalized.oddsFinalizedAt.getTime());
    await refreshEventOdds(event.id);
    assert.deepEqual(await get(), row);
    const replacement = await prisma.fight.create({ data: { ...card, oddsExcluded: true } });
    assert.equal(await prisma.fightOdds.count({ where: { fightId: replacement.id } }), 0);
    assert.equal(settlementOdds(finalized, [{ ...active, odds: { ...row, fighter1Id: b.id } }])?.(active.id, a.id), null);
    await assert.rejects(prisma.event.update({ where: { id: event.id }, data: { deadline: new Date(Date.now() + 60_000) } }));
    await assert.rejects(prisma.fight.update({ where: { id: active.id }, data: { fighter2Id: a.id } }));
    console.log("initial 200/200; injected 6h-1ms unchanged; 6h result 2:1, 160/283; VOID/TBD/excluded no row; immutable deadline/card; mismatched odds held");
  } finally {
    await prisma.$disconnect();
  }
});

test("I02–I06: missing odds repair preserves the periodic clock and finalizes under the SQLite lock", {
  skip: process.env.C1F_SQLITE_TEST !== "1",
}, async () => {
  assert.match(process.env.DATABASE_URL ?? "", /^file:\/tmp\/c1f-[^/]+\/test\.sqlite$/);
  const interval = 6 * 60 * 60 * 1000;
  const now = await databaseNow();
  const deadline = new Date(now.getTime() + 60_000);
  const event = await prisma.event.create({ data: { name: "Synthetic repair", oddsManaged: true, deadline, date: deadline } });
  const a = await prisma.fighter.create({ data: { name: "Repair A" } });
  const b = await prisma.fighter.create({ data: { name: "Repair B" } });
  const card = { eventId: event.id, fighter1Id: a.id, fighter2Id: b.id };
  const existing = await prisma.fight.create({ data: card });
  await refreshEventOdds(event.id);
  const getOdds = (fightId: number) => prisma.fightOdds.findUniqueOrThrow({ where: { fightId } });
  const getEvent = () => prisma.event.findUniqueOrThrow({ where: { id: event.id } });
  const originalOdds = await getOdds(existing.id);
  const originalClock = (await getEvent()).oddsUpdatedAt!;
  const empty = await prisma.fight.create({ data: card });
  const supported = await prisma.fight.create({ data: card });
  const tbd = await prisma.fight.create({ data: { ...card, fighter2Id: null } });
  const voided = await prisma.fight.create({ data: { ...card, status: "cancelled", cancelReason: "REPLACED_BEFORE_DEADLINE" } });
  const excluded = await prisma.fight.create({ data: { ...card, oddsExcluded: true } });
  const legacy = await prisma.event.create({ data: { name: "Synthetic legacy", date: deadline, deadline } });
  const legacyFight = await prisma.fight.create({ data: { ...card, eventId: legacy.id } });
  for (const point of [33, 0]) {
    const user = await prisma.user.create({ data: { name: "Synthetic", email: `repair-${point}@example.invalid` } });
    await prisma.prediction.create({ data: { fightId: supported.id, userId: user.id, point, predictedWinnerId: point ? a.id : b.id } });
  }
  const stop = startOddsScheduler();
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await prisma.fightOdds.findUnique({ where: { fightId: supported.id } })) break;
      await setTimeout(20);
    }
    const restored = await getOdds(supported.id);
    const initial = await getOdds(empty.id);
    assert.deepEqual([restored.supporterCount1, restored.supporterCount2, restored.multiplier1, restored.multiplier2], [1, 0, 105, 450]);
    assert.deepEqual([initial.supporterCount1, initial.supporterCount2, initial.multiplier1, initial.multiplier2], [0, 0, 200, 200]);
    assert.deepEqual(await getOdds(existing.id), originalOdds);
    assert.deepEqual((await getEvent()).oddsUpdatedAt, originalClock);
    const concurrent = await prisma.fight.create({ data: card });
    await Promise.all([refreshEventOdds(event.id), refreshEventOdds(event.id)]);
    assert.equal(await prisma.fightOdds.count({ where: { fightId: concurrent.id } }), 1);
    // Simulate the prior update being six hours old without moving the real cutoff.
    await prisma.event.update({ where: { id: event.id }, data: { oddsUpdatedAt: new Date(originalClock.getTime() - interval) } });
    await refreshEventOdds(event.id);
    assert.ok((await getOdds(existing.id)).updatedAt > originalOdds.updatedAt);
    assert.ok((await getEvent()).oddsUpdatedAt! > originalClock);
    const atCutoff = await prisma.fight.create({ data: card });
    await prisma.$transaction(async (tx) => {
      await lockEvent(tx, event.id);
      await tx.event.update({ where: { id: event.id }, data: { deadline: await databaseNow(tx) } });
    });
    await refreshEventOdds(event.id);
    const finalized = await getEvent();
    const finalRow = await getOdds(atCutoff.id);
    assert.ok(finalized.oddsFinalizedAt);
    assert.deepEqual((await getOdds(supported.id)).updatedAt, finalized.oddsFinalizedAt);
    assert.deepEqual(finalRow.updatedAt, finalized.oddsFinalizedAt);
    await refreshEventOdds(event.id);
    assert.deepEqual(await getEvent(), finalized);
    assert.deepEqual(await getOdds(atCutoff.id), finalRow);
    assert.equal(await prisma.fightOdds.count({ where: { fightId: { in: [tbd.id, voided.id, excluded.id, legacyFight.id] } } }), 0);
    console.log("I02–I06: scheduler 0:0=200/200, 1:0=105/450; row/clock unchanged; concurrent count=1; cutoff timestamps equal");
  } finally {
    stop();
    await prisma.$disconnect();
  }
});
