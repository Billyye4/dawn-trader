-- CreateTable
CREATE TABLE "CashReserve" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "amountCents" INTEGER NOT NULL,
    "dueDay" INTEGER NOT NULL,
    "remindDays" INTEGER NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "CashReserveChange" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "ts" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "oldAmountCents" INTEGER,
    "newAmountCents" INTEGER NOT NULL,
    "oldDueDay" INTEGER,
    "newDueDay" INTEGER NOT NULL,
    "oldRemindDays" INTEGER,
    "newRemindDays" INTEGER NOT NULL
);

