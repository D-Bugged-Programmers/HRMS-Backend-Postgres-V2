-- Overtime hourly rate basis, configurable per company (Payroll Settings > Overtime): which earning components make up
-- the rate (Basic by default) and the hours / days in a month. Defaults keep today's maths: full-month Basic / 208 per
-- hour and / 30 per day of pay. Additive only.
ALTER TABLE "payroll_settings" ADD COLUMN IF NOT EXISTS "overtimeRateComponents" TEXT[] NOT NULL DEFAULT ARRAY['BASIC']::TEXT[];
ALTER TABLE "payroll_settings" ADD COLUMN IF NOT EXISTS "overtimeHoursPerMonth" DOUBLE PRECISION NOT NULL DEFAULT 208;
ALTER TABLE "payroll_settings" ADD COLUMN IF NOT EXISTS "overtimeDaysPerMonth" DOUBLE PRECISION NOT NULL DEFAULT 30;

-- The Overtime Pay component still on the built-in formula reads the new settings instead of the fixed 208 / 30.
-- With the defaults above the result is identical. A formula a company has changed is left exactly as it is.
UPDATE "salary_components"
SET "formula" = 'ROUND(OT_WEIGHTED_HOURS * (OT_RATE_BASE / OT_HOURS_PER_MONTH) + OT_DAY_PAY_DAYS * (OT_RATE_BASE / OT_DAYS_PER_MONTH), 0)'
WHERE "code" = 'OVERTIME_PAY'
  AND "formula" = 'ROUND(OT_WEIGHTED_HOURS * (BASIC_RATE / 208) + OT_DAY_PAY_DAYS * (BASIC_RATE / 30), 0)';
