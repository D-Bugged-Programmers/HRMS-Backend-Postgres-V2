-- Biometric agent v2 (Go exe): sync from the last sync date (watermark), source config held on the server,
-- optional IP allowlist, and one-time activation codes exchanged by the agent for its key.

-- AlterTable
ALTER TABLE "biometric_agents"
    ADD COLUMN "syncedThrough" TIMESTAMP(3),
    ADD COLUMN "initialBackfillDays" INTEGER NOT NULL DEFAULT 7,
    ADD COLUMN "sourceConfig" JSONB,
    ADD COLUMN "allowedIps" TEXT[] DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "activationCodeHash" TEXT,
    ADD COLUMN "activationExpiresAt" TIMESTAMP(3),
    ADD COLUMN "activationCreatedById" TEXT,
    ADD COLUMN "lastRunMachine" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "biometric_agents_activationCodeHash_key" ON "biometric_agents"("activationCodeHash");
