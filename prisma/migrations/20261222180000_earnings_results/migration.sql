-- AlterTable
ALTER TABLE "EarningsEvent" ADD COLUMN "actualSeenAt" DATETIME;
ALTER TABLE "EarningsEvent" ADD COLUMN "epsActual" REAL;
ALTER TABLE "EarningsEvent" ADD COLUMN "epsEstimate" REAL;
ALTER TABLE "EarningsEvent" ADD COLUMN "fiscalQuarter" INTEGER;
ALTER TABLE "EarningsEvent" ADD COLUMN "fiscalYear" INTEGER;
