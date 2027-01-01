-- Control Center: void reason, alert snooze, first-reply timer and saved list filters. Additive only (nothing is dropped or rewritten) and safe to run twice.

-- AlterTable
ALTER TABLE "cc_invoices"
    ADD COLUMN IF NOT EXISTS "voidReason" TEXT,
    ADD COLUMN IF NOT EXISTS "voidedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "cc_alerts" ADD COLUMN IF NOT EXISTS "snoozedUntil" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "cc_tickets" ADD COLUMN IF NOT EXISTS "firstResponseAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE IF NOT EXISTS "cc_saved_filters" (
    "id" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "page" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cc_saved_filters_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "cc_saved_filters_adminId_page_idx" ON "cc_saved_filters"("adminId", "page");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "cc_saved_filters_adminId_page_name_key" ON "cc_saved_filters"("adminId", "page", "name");
