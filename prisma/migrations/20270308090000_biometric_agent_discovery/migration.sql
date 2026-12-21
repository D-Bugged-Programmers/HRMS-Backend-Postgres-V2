-- What the biometric agent found on the client PC (columns and sample rows of the attendance view), for the
-- Control Panel's column-mapping dropdowns.

-- AlterTable
ALTER TABLE "biometric_agents"
    ADD COLUMN "discoveredSource" JSONB,
    ADD COLUMN "discoveredAt" TIMESTAMP(3);
