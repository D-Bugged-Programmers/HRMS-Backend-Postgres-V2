-- Defaults only for the figures: existing organizations keep their stored PF ceiling and NPS rate.
ALTER TABLE "payroll_settings" ALTER COLUMN "pfWageCeiling" SET DEFAULT 25000;
ALTER TABLE "payroll_settings" ALTER COLUMN "npsEmployerRate" SET DEFAULT 14;

-- The higher TDS rate without PAN is a legal requirement: on for everyone.
ALTER TABLE "payroll_settings" ALTER COLUMN "higherTdsWithoutPan" SET DEFAULT true;
UPDATE "payroll_settings" SET "higherTdsWithoutPan" = true;

-- Returning excess TDS in a final settlement is now opt-in.
ALTER TABLE "payroll_settings" ALTER COLUMN "refundExcessTdsOnExit" SET DEFAULT false;
UPDATE "payroll_settings" SET "refundExcessTdsOnExit" = false;
