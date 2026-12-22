-- Non-destructive additive migration for 4 parallel Zebu accounts
-- All existing production rows cleanly default to accountSlot = 1.

ALTER TABLE "BrokerCredentials"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "accountLabel" TEXT NOT NULL DEFAULT 'Account 1',
  ADD COLUMN IF NOT EXISTS "executionEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE UNIQUE INDEX IF NOT EXISTS "BrokerCredentials_accountSlot_key" ON "BrokerCredentials"("accountSlot");
CREATE INDEX IF NOT EXISTS "BrokerCredentials_accountSlot_isActive_idx" ON "BrokerCredentials"("accountSlot", "isActive");

ALTER TABLE "BrokerSessions"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS "BrokerSessions_accountSlot_isActive_idx" ON "BrokerSessions"("accountSlot", "isActive");

ALTER TABLE "Orders"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "accountClientId" TEXT;

DROP INDEX IF EXISTS "Orders_brokerOrderId_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Orders_accountSlot_brokerOrderId_key" ON "Orders"("accountSlot", "brokerOrderId");
CREATE INDEX IF NOT EXISTS "Orders_tradingDate_accountSlot_status_idx" ON "Orders"("tradingDate", "accountSlot", "status");

ALTER TABLE "Positions"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "accountClientId" TEXT;

CREATE INDEX IF NOT EXISTS "Positions_tradingDate_accountSlot_isOpen_idx" ON "Positions"("tradingDate", "accountSlot", "isOpen");

ALTER TABLE "DailyCapitalSnapshot"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1;

DROP INDEX IF EXISTS "DailyCapitalSnapshot_tradingDayId_key";
DROP INDEX IF EXISTS "DailyCapitalSnapshot_tradingDate_key";
CREATE UNIQUE INDEX IF NOT EXISTS "DailyCapitalSnapshot_tradingDate_accountSlot_key" ON "DailyCapitalSnapshot"("tradingDate", "accountSlot");

ALTER TABLE "CapitalAllocationAudit"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS "CapitalAllocationAudit_tradingDate_accountSlot_createdAt_idx"
  ON "CapitalAllocationAudit"("tradingDate", "accountSlot", "createdAt");

ALTER TABLE "MultiStrikeExecutionAudit"
  ADD COLUMN IF NOT EXISTS "accountSlot" INTEGER NOT NULL DEFAULT 1;
