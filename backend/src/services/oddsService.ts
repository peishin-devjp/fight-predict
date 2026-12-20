import type { Event, Fight, FightOdds, Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import prisma from "../lib/prisma";
import { runPredictionTransaction } from "./predictionTransaction";
import { calculateDifficultyMultiplierDecimal } from "../utils/difficultyMultiplier";

const UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
const CHECK_INTERVAL = 60 * 1000;
const WARNING_DELAY = 5 * CHECK_INTERVAL;

export async function lockEvent(tx: Prisma.TransactionClient, eventId: number) {
  return tx.$executeRaw`UPDATE "Event" SET "name" = "name" WHERE "id" = ${eventId}`;
}

export async function databaseNow(tx: Prisma.TransactionClient = prisma) {
  const [clock] = await tx.$queryRaw<{ ms: bigint }[]>`
    SELECT CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER) AS ms
  `;
  if (!clock) throw new Error("SQLite clock unavailable");
  return new Date(Number(clock.ms));
}

export function multiplierHundredths(supporters: number, total: number) {
  if (total === 0) return 200;
  const rate = new Decimal(supporters).times(100).div(total);
  return calculateDifficultyMultiplierDecimal(rate)
    .times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

export function oddsEligible(fight: Pick<Fight, "fighter2Id" | "oddsExcluded" | "cancelReason">) {
  return fight.fighter2Id !== null && !fight.oddsExcluded &&
    fight.cancelReason !== "REPLACED_BEFORE_DEADLINE";
}

const missingEligibleOdds = {
  fighter2Id: { not: null },
  oddsExcluded: false,
  OR: [{ cancelReason: null }, { cancelReason: { not: "REPLACED_BEFORE_DEADLINE" } }],
  odds: { is: null },
} satisfies Prisma.FightWhereInput;

// A newly created or newly completed card has no predictions. Keep this
// write in the card transaction, without moving the event's refresh clock.
export async function initializeLockedFightOdds(tx: Prisma.TransactionClient, event: Event, fight: Fight) {
  if (!event.oddsManaged || event.oddsFinalizedAt || !oddsEligible(fight) || fight.fighter2Id === null) return;
  const now = await databaseNow(tx);
  if (now >= event.deadline) {
    await updateLockedOdds(tx, event, now);
    return;
  }
  await tx.fightOdds.create({
    data: {
      fightId: fight.id, fighter1Id: fight.fighter1Id, fighter2Id: fight.fighter2Id,
      supporterCount1: 0, supporterCount2: 0, multiplier1: 200, multiplier2: 200, updatedAt: now,
    },
  });
}

export function validOdds(fight: Fight, row: FightOdds | null, finalizedAt?: Date | null): row is FightOdds {
  return row !== null && row.fightId === fight.id &&
    row.fighter1Id === fight.fighter1Id && row.fighter2Id === fight.fighter2Id &&
    (!finalizedAt || row.updatedAt.getTime() === finalizedAt.getTime()) &&
    [row.multiplier1, row.multiplier2].every((value) => Number.isInteger(value) && value >= 105 && value <= 450) &&
    [row.supporterCount1, row.supporterCount2].every((value) => Number.isInteger(value) && value >= 0);
}

// Call only after obtaining the SQLite write lock, with the event read under that lock.
export async function updateLockedOdds(
  tx: Prisma.TransactionClient,
  event: Event,
  now: Date
) {
  if (!event.oddsManaged || event.oddsFinalizedAt) return;
  const finalize = now >= event.deadline;
  const repairOnly = !finalize && event.oddsUpdatedAt !== null &&
    now.getTime() - event.oddsUpdatedAt.getTime() < UPDATE_INTERVAL;

  const fights = await tx.fight.findMany({
    where: { eventId: event.id, ...(repairOnly ? missingEligibleOdds : {}) },
    include: { predictions: { where: { point: { gt: 0 } }, select: { predictedWinnerId: true } } },
  });

  for (const fight of fights) {
    if (!oddsEligible(fight) || fight.fighter2Id === null) continue;
    const supporterCount1 = fight.predictions.filter((p) => p.predictedWinnerId === fight.fighter1Id).length;
    const supporterCount2 = fight.predictions.filter((p) => p.predictedWinnerId === fight.fighter2Id).length;
    const total = supporterCount1 + supporterCount2;
    const values = {
      fighter1Id: fight.fighter1Id,
      fighter2Id: fight.fighter2Id,
      supporterCount1,
      supporterCount2,
      multiplier1: multiplierHundredths(supporterCount1, total),
      multiplier2: multiplierHundredths(supporterCount2, total),
      updatedAt: now,
    };
    const create = { fightId: fight.id, ...values };
    if (repairOnly) {
      await tx.fightOdds.create({ data: create });
    } else {
      await tx.fightOdds.upsert({ where: { fightId: fight.id }, create, update: values });
    }
  }

  if (repairOnly) {
    const latestNow = await databaseNow(tx);
    if (latestNow >= event.deadline) await updateLockedOdds(tx, event, latestNow);
    return;
  }

  await tx.event.update({
    where: { id: event.id },
    data: { oddsUpdatedAt: now, ...(finalize ? { oddsFinalizedAt: now } : {}) },
  });
}

const failures = new Set<number>();
const warnings = new Set<number>();

export async function refreshEventOdds(eventId: number) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event?.oddsManaged || event.oddsFinalizedAt) return;
  const now = await databaseNow();
  if (now < event.deadline && event.oddsUpdatedAt &&
      now.getTime() - event.oddsUpdatedAt.getTime() < UPDATE_INTERVAL &&
      !(await prisma.fight.findFirst({
        where: { eventId, ...missingEligibleOdds }, select: { id: true },
      }))) return;
  if (now.getTime() - event.deadline.getTime() >= WARNING_DELAY && !warnings.has(eventId)) {
    warnings.add(eventId);
    console.warn("Odds finalization is at least five minutes overdue", { eventId });
  }
  try {
    // Admission is shared with prediction saves so competing refreshes
    // cannot hold the SQLite writer pool in its default long busy wait.
    await runPredictionTransaction(async (tx) => {
      if (!(await lockEvent(tx, eventId))) return;
      const latest = await tx.event.findUniqueOrThrow({ where: { id: eventId } });
      await updateLockedOdds(tx, latest, await databaseNow(tx));
    });
    if (failures.delete(eventId)) console.info("Odds processing recovered", { eventId });
    warnings.delete(eventId);
  } catch (error) {
    if (!failures.has(eventId)) {
      failures.add(eventId);
      console.error("Odds processing failed", { eventId, error: error instanceof Error ? error.name : "Unknown" });
    }
    throw error;
  }
}

export async function tryRefreshOdds(eventId: number) {
  try {
    await refreshEventOdds(eventId);
    return true;
  } catch {
    return false;
  }
}

export function startOddsScheduler() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = await databaseNow();
      const events = await prisma.event.findMany({
        where: {
          oddsManaged: true,
          oddsFinalizedAt: null,
          OR: [
            { deadline: { lte: now } },
            { oddsUpdatedAt: null },
            { fights: { some: missingEligibleOdds } },
            { oddsUpdatedAt: { lte: new Date(now.getTime() - UPDATE_INTERVAL) } },
          ],
        },
        select: { id: true },
      });
      for (const event of events) await tryRefreshOdds(event.id);
    } catch {
      console.error("Odds scheduler could not inspect pending events");
    } finally {
      running = false;
    }
  }
  void tick();
  const timer = setInterval(() => void tick(), CHECK_INTERVAL);
  timer.unref();
  return () => clearInterval(timer);
}

export function settlementOdds(event: Event, fights: (Fight & { odds: FightOdds | null })[]) {
  if (!event.oddsManaged) return undefined;
  const byId = new Map(fights.map((fight) => [fight.id, fight]));
  return (fightId: number, fighterId: number) => {
    const fight = byId.get(fightId);
    if (!event.oddsFinalizedAt || !fight || !oddsEligible(fight) ||
        !validOdds(fight, fight.odds, event.oddsFinalizedAt)) return null;
    const row = fight.odds;
    const total = row.supporterCount1 + row.supporterCount2;
    if (fighterId !== row.fighter1Id && fighterId !== row.fighter2Id) return null;
    const first = fighterId === row.fighter1Id;
    return {
      supportRate: total === 0 ? 50 : 100 * (first ? row.supporterCount1 : row.supporterCount2) / total,
      multiplierHundredths: first ? row.multiplier1 : row.multiplier2,
    };
  };
}
