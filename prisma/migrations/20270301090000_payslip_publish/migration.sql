ALTER TABLE "payroll_runs" ADD COLUMN "publishedAt" TIMESTAMP(3);
ALTER TABLE "payroll_runs" ADD COLUMN "publishedById" TEXT;

-- Payslips employees could already see stay visible.
UPDATE "payroll_runs" SET "publishedAt" = COALESCE("paidAt", "lockedAt", "approvedAt", CURRENT_TIMESTAMP)
WHERE "status" IN ('LOCKED', 'PAID') OR "isFinalSettlement";
