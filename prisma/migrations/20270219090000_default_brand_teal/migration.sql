-- The default brand colour is now teal green (#007f73) instead of blue (#0646b8).
-- New companies and new payslip templates start with it; a company can still pick its own colour in Branding.
-- Rows that still hold the previous defaults (blue, or the older indigo) were never customised, so they follow the new default.
-- Any other colour was chosen on purpose and is left alone.
-- The code-side default lives in src/common/brand-defaults.ts; keep the two in step.
ALTER TABLE "organizations" ALTER COLUMN "primaryColor" SET DEFAULT '#007f73';
UPDATE "organizations" SET "primaryColor" = '#007f73' WHERE lower("primaryColor") IN ('#0646b8', '#5546e0');

ALTER TABLE "payroll_templates" ALTER COLUMN "primaryColor" SET DEFAULT '#007f73';
UPDATE "payroll_templates" SET "primaryColor" = '#007f73' WHERE lower("primaryColor") IN ('#0646b8', '#5546e0');
-- Payslip templates created from the platform default also copied the primary colour into the accent.
UPDATE "payroll_templates" SET "accentColor" = '#007f73' WHERE lower("accentColor") IN ('#0646b8', '#5546e0');
