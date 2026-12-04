-- AlterTable
ALTER TABLE "IngestRun" ADD COLUMN "costUsd" REAL;

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Position" (
    "snapshotId" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "avgCost" REAL,
    "marketValue" REAL NOT NULL,

    PRIMARY KEY ("snapshotId", "symbol"),
    CONSTRAINT "Position_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "PortfolioSnapshot" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Position" ("avgCost", "marketValue", "quantity", "snapshotId", "symbol") SELECT "avgCost", "marketValue", "quantity", "snapshotId", "symbol" FROM "Position";
DROP TABLE "Position";
ALTER TABLE "new_Position" RENAME TO "Position";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
