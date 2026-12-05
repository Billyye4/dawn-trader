-- Live selection is separate from immutable, deduplicated research snapshots.
CREATE TABLE "ScreenState" (
  "kind" TEXT NOT NULL PRIMARY KEY,
  "runId" INTEGER NOT NULL,
  CONSTRAINT "ScreenState_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ScreenRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Preserve the pre-upgrade default until the next manual or worker run.
INSERT INTO "ScreenState" ("kind", "runId")
SELECT 'live', MAX("id") FROM "ScreenRun" WHERE "kind" = 'live' HAVING MAX("id") IS NOT NULL;
