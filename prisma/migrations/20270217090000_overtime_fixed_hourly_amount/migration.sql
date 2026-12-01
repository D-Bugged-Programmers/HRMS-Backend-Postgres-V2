-- Overtime rule sets can pay a fixed amount per hour (rates.fixedHourlyAmount, no schema change). That overtime reaches
-- payroll as OT_FIXED_PAY, so the Overtime Pay component still on the built-in formula adds it. Nothing changes for
-- anyone without such a rule set (OT_FIXED_PAY is 0). A formula a company has changed is left exactly as it is.
UPDATE "salary_components"
SET "formula" = 'ROUND(OT_WEIGHTED_HOURS * (OT_RATE_BASE / OT_HOURS_PER_MONTH) + OT_DAY_PAY_DAYS * (OT_RATE_BASE / OT_DAYS_PER_MONTH) + OT_FIXED_PAY, 0)'
WHERE "code" = 'OVERTIME_PAY'
  AND "formula" = 'ROUND(OT_WEIGHTED_HOURS * (OT_RATE_BASE / OT_HOURS_PER_MONTH) + OT_DAY_PAY_DAYS * (OT_RATE_BASE / OT_DAYS_PER_MONTH), 0)';
