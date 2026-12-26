-- "stop" for a stop held at the broker. Every order so far was a limit order.
ALTER TABLE "Order" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'limit';

-- Stops are numbered apart from Dawn's own tries at selling.
DROP INDEX "Order_entryId_attempt_key";
CREATE UNIQUE INDEX "Order_entryId_type_attempt_key" ON "Order"("entryId", "type", "attempt");

-- At most one unfinished sale per buy, whatever the code does: the shares can't be offered twice.
CREATE UNIQUE INDEX "Order_one_open_sale" ON "Order"("entryId") WHERE "side" = 'sell' AND "finishedAt" IS NULL;
