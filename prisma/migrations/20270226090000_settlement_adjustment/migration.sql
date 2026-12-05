ALTER TABLE "settlements" ADD COLUMN "adjustmentAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "settlements" ADD COLUMN "adjustmentReason" TEXT;
