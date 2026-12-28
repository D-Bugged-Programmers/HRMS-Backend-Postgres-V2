-- Biometric sync (Case B): an agent on the client's server reads their biometric database (Matrix COSEC)
-- and pushes punches here. Adds the BIOMETRIC punch source and the agent / mapping / raw punch / log tables.

-- CreateEnum
CREATE TYPE "BiometricPunchStatus" AS ENUM ('PENDING', 'PROCESSED', 'UNMAPPED', 'REJECTED');

-- CreateEnum
CREATE TYPE "BiometricSyncStatus" AS ENUM ('SUCCESS', 'FAILED');

-- AlterEnum
ALTER TYPE "PunchSource" ADD VALUE 'BIOMETRIC';

-- CreateTable
CREATE TABLE "biometric_agents" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "scheduleCron" TEXT NOT NULL DEFAULT '0 10,14,19 * * *',
    "lookbackDays" INTEGER NOT NULL DEFAULT 3,
    "agentVersion" TEXT,
    "lastSeenAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "lastSyncStatus" "BiometricSyncStatus",
    "lastSyncError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "biometric_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "biometric_device_mappings" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "deviceUserId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "biometric_device_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "biometric_raw_punches" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "deviceUserId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL DEFAULT '',
    "direction" TEXT,
    "punchTime" TIMESTAMP(3) NOT NULL,
    "status" "BiometricPunchStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "punchId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "biometric_raw_punches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "biometric_sync_logs" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "BiometricSyncStatus" NOT NULL,
    "fetched" INTEGER NOT NULL DEFAULT 0,
    "inserted" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "biometric_sync_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "biometric_agents_organizationId_key" ON "biometric_agents"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "biometric_agents_keyPrefix_key" ON "biometric_agents"("keyPrefix");

-- CreateIndex
CREATE INDEX "biometric_device_mappings_organizationId_employeeId_idx" ON "biometric_device_mappings"("organizationId", "employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "biometric_device_mappings_organizationId_deviceUserId_key" ON "biometric_device_mappings"("organizationId", "deviceUserId");

-- CreateIndex
CREATE INDEX "biometric_raw_punches_organizationId_status_idx" ON "biometric_raw_punches"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "biometric_raw_punches_organizationId_deviceUserId_deviceId__key" ON "biometric_raw_punches"("organizationId", "deviceUserId", "deviceId", "punchTime");

-- CreateIndex
CREATE INDEX "biometric_sync_logs_organizationId_createdAt_idx" ON "biometric_sync_logs"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "biometric_agents" ADD CONSTRAINT "biometric_agents_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_device_mappings" ADD CONSTRAINT "biometric_device_mappings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_device_mappings" ADD CONSTRAINT "biometric_device_mappings_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_raw_punches" ADD CONSTRAINT "biometric_raw_punches_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "biometric_sync_logs" ADD CONSTRAINT "biometric_sync_logs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

