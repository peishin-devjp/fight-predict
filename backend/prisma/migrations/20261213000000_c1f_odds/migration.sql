ALTER TABLE "Event" ADD COLUMN "oddsManaged" BOOLEAN NOT NULL DEFAULT false CHECK ("oddsManaged" IN (0, 1));
ALTER TABLE "Event" ADD COLUMN "oddsUpdatedAt" DATETIME;
ALTER TABLE "Event" ADD COLUMN "oddsFinalizedAt" DATETIME;
ALTER TABLE "Fight" ADD COLUMN "oddsExcluded" BOOLEAN NOT NULL DEFAULT false CHECK ("oddsExcluded" IN (0, 1));

CREATE TABLE "FightOdds" (
  "fightId" INTEGER NOT NULL PRIMARY KEY REFERENCES "Fight" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "fighter1Id" INTEGER NOT NULL REFERENCES "Fighter" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "fighter2Id" INTEGER NOT NULL REFERENCES "Fighter" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "supporterCount1" INTEGER NOT NULL CHECK (typeof("supporterCount1") = 'integer' AND "supporterCount1" >= 0),
  "supporterCount2" INTEGER NOT NULL CHECK (typeof("supporterCount2") = 'integer' AND "supporterCount2" >= 0),
  "multiplier1" INTEGER NOT NULL CHECK (typeof("multiplier1") = 'integer' AND "multiplier1" BETWEEN 105 AND 450),
  "multiplier2" INTEGER NOT NULL CHECK (typeof("multiplier2") = 'integer' AND "multiplier2" BETWEEN 105 AND 450),
  "updatedAt" DATETIME NOT NULL,
  CHECK ("fighter1Id" <> "fighter2Id")
);

CREATE TRIGGER "FightOdds_insert_valid" BEFORE INSERT ON "FightOdds"
WHEN NOT EXISTS (
  SELECT 1 FROM "Fight" f JOIN "Event" e ON e."id" = f."eventId"
  WHERE f."id" = NEW."fightId" AND e."oddsManaged" = 1 AND e."oddsFinalizedAt" IS NULL
    AND f."fighter1Id" = NEW."fighter1Id" AND f."fighter2Id" = NEW."fighter2Id"
)
BEGIN SELECT RAISE(ABORT, 'Invalid odds insert'); END;

CREATE TRIGGER "FightOdds_update_valid" BEFORE UPDATE ON "FightOdds"
WHEN NEW."fightId" <> OLD."fightId" OR NOT EXISTS (
  SELECT 1 FROM "Fight" f JOIN "Event" e ON e."id" = f."eventId"
  WHERE f."id" = OLD."fightId" AND e."oddsFinalizedAt" IS NULL
    AND f."fighter1Id" = NEW."fighter1Id" AND f."fighter2Id" = NEW."fighter2Id"
)
BEGIN SELECT RAISE(ABORT, 'Invalid odds update'); END;

CREATE TRIGGER "FightOdds_delete_finalized" BEFORE DELETE ON "FightOdds"
WHEN EXISTS (
  SELECT 1 FROM "Fight" f JOIN "Event" e ON e."id" = f."eventId"
  WHERE f."id" = OLD."fightId" AND e."oddsFinalizedAt" IS NOT NULL
)
BEGIN SELECT RAISE(ABORT, 'Finalized odds cannot be deleted'); END;

CREATE TRIGGER "Event_odds_insert_valid" BEFORE INSERT ON "Event"
WHEN NEW."oddsFinalizedAt" IS NOT NULL OR NEW."oddsUpdatedAt" IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Event odds must be initialized after creation'); END;

CREATE TRIGGER "Event_odds_update_valid"
BEFORE UPDATE OF "oddsManaged", "oddsUpdatedAt", "oddsFinalizedAt", "deadline" ON "Event"
WHEN NEW."oddsManaged" <> OLD."oddsManaged"
  OR (NEW."oddsManaged" = 0 AND (NEW."oddsUpdatedAt" IS NOT NULL OR NEW."oddsFinalizedAt" IS NOT NULL))
  OR (OLD."oddsFinalizedAt" IS NOT NULL AND (
    NEW."oddsFinalizedAt" IS NOT OLD."oddsFinalizedAt"
    OR NEW."deadline" IS NOT OLD."deadline"
    OR NEW."oddsUpdatedAt" IS NOT OLD."oddsUpdatedAt"
  ))
  OR (OLD."oddsFinalizedAt" IS NULL AND NEW."oddsFinalizedAt" IS NOT NULL AND (
    NEW."oddsFinalizedAt" < NEW."deadline"
    OR NEW."oddsUpdatedAt" IS NOT NEW."oddsFinalizedAt"
    OR EXISTS (
      SELECT 1 FROM "Fight" f LEFT JOIN "FightOdds" o ON o."fightId" = f."id"
      WHERE f."eventId" = OLD."id" AND f."fighter2Id" IS NOT NULL AND f."oddsExcluded" = 0
        AND f."CancelReason" IS NOT 'REPLACED_BEFORE_DEADLINE'
        AND (o."fightId" IS NULL OR o."updatedAt" IS NOT NEW."oddsFinalizedAt"
          OR o."fighter1Id" <> f."fighter1Id" OR o."fighter2Id" <> f."fighter2Id")
    )
  ))
BEGIN SELECT RAISE(ABORT, 'Invalid event odds transition'); END;

CREATE TRIGGER "Fight_odds_guard_insert" BEFORE INSERT ON "Fight"
WHEN NEW."oddsExcluded" = 0 AND EXISTS (
  SELECT 1 FROM "Event" e WHERE e."id" = NEW."eventId" AND e."oddsManaged" = 1
    AND (e."oddsFinalizedAt" IS NOT NULL OR e."deadline" <= CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER))
)
BEGIN SELECT RAISE(ABORT, 'Odds card is closed'); END;

CREATE TRIGGER "Fight_odds_preserve_card" BEFORE UPDATE OF "fighter1Id", "fighter2Id", "eventId", "oddsExcluded", "CancelReason" ON "Fight"
WHEN (
  NEW."fighter1Id" IS NOT OLD."fighter1Id" OR NEW."fighter2Id" IS NOT OLD."fighter2Id"
  OR NEW."eventId" IS NOT OLD."eventId" OR NEW."oddsExcluded" IS NOT OLD."oddsExcluded"
  OR (NEW."CancelReason" IS 'REPLACED_BEFORE_DEADLINE') <> (OLD."CancelReason" IS 'REPLACED_BEFORE_DEADLINE')
) AND EXISTS (
  SELECT 1 FROM "Event" e WHERE e."id" IN (OLD."eventId", NEW."eventId") AND e."oddsManaged" = 1
    AND (e."oddsFinalizedAt" IS NOT NULL OR e."deadline" <= CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER))
)
BEGIN SELECT RAISE(ABORT, 'Odds card is closed'); END;

CREATE TRIGGER "Fight_odds_preserve_delete" BEFORE DELETE ON "Fight"
WHEN EXISTS (
  SELECT 1 FROM "Event" e WHERE e."id" = OLD."eventId" AND e."oddsManaged" = 1
    AND (e."oddsFinalizedAt" IS NOT NULL OR e."deadline" <= CAST(unixepoch('now', 'subsec') * 1000 AS INTEGER))
)
BEGIN SELECT RAISE(ABORT, 'Odds card is closed'); END;
