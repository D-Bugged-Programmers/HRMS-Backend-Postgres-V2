-- Payslip settings per sister company, extra lines, and the saved look of issued payslips. Additive only.
ALTER TABLE "payroll_templates" ADD COLUMN "brandId" TEXT, ADD COLUMN "extraLines" JSONB NOT NULL DEFAULT '[]';
CREATE UNIQUE INDEX "payroll_templates_organizationId_brandId_key" ON "payroll_templates"("organizationId", "brandId");
ALTER TABLE "payroll_runs" ADD COLUMN "payslipSnapshot" JSONB;
