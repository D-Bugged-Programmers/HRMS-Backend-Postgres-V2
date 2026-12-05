-- A past month's payslip uploaded from a salary sheet (additive only).
ALTER TABLE "payroll_runs" ADD COLUMN "importedAt" TIMESTAMP(3);
