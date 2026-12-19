import { Prisma, PrismaClient } from "@prisma/client";
import { setTimeout } from "node:timers/promises";

const ADMISSION_TIMEOUT_MS = 150;
const TRANSACTION_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 175;
const RETRY_JITTER_MS = 50;

let client: PrismaClient | undefined;

function predictionClient(): PrismaClient {
  if (client) return client;
  const source = process.env.DATABASE_URL;
  if (!source?.startsWith("file:")) {
    throw new Error("Prediction and odds transactions require a SQLite database URL");
  }
  const separator = source.indexOf("?");
  const path = separator < 0 ? source : source.slice(0, separator);
  const options = new URLSearchParams(separator < 0 ? "" : source.slice(separator + 1));
  // SQLite busy timeout is specified in whole seconds by Prisma 6.19.
  // Share it with competing odds refreshes; other transactions retain their settings.
  options.set("socket_timeout", "1");
  options.set("connection_limit", "1");
  client = new PrismaClient({ datasourceUrl: `${path}?${options}` });
  return client;
}

export class PredictionDatabaseBusy extends Error {}

function isAdmissionContention(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return error.code === "P1008" ||
    (error.code === "P2028" && /Unable to start a transaction in the given time/i.test(error.message));
}

export async function runPredictionTransaction<T>(
  save: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let callbackStarted = false;
    try {
      return await predictionClient().$transaction(async (tx) => {
        callbackStarted = true;
        return save(tx);
      }, { maxWait: ADMISSION_TIMEOUT_MS, timeout: TRANSACTION_TIMEOUT_MS });
    } catch (error) {
      // Prisma's SQLite BEGIN IMMEDIATE happens before this callback. If the
      // callback ran, SQL may have run or COMMIT may have an unknown outcome.
      if (callbackStarted || !isAdmissionContention(error)) throw error;
      if (attempt !== 0) throw new PredictionDatabaseBusy("Prediction database busy");
      await setTimeout(RETRY_DELAY_MS + Math.floor(Math.random() * RETRY_JITTER_MS));
    }
  }
}

export async function disconnectPredictionClient() {
  await client?.$disconnect();
}
