-- Attendance rules (Organization Settings > Attendance rules) need two built-ins in every company. Additive only:
-- nothing existing is changed or removed.

-- On Duty (Out-door Duty): a leave type whose approved days count as Present. Added switched OFF - a company that uses
-- it turns it on. Skipped where the company already has an OD code or an "On Duty" type.
INSERT INTO "leave_types" (
  "id", "organizationId", "name", "code", "description", "color", "isActive", "isPaid", "displayOrder",
  "allocationType", "annualQuota", "accrualFrequency", "prorateOnJoining", "rules", "isSystemDefault",
  "showInLeaveTracker", "countInTotalBalance", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::text, o."id", 'On Duty', 'OD',
  'Out-door duty: work away from the office (client visit, field work, training). Counts as present.', '#14b8a6',
  false, true, 16, 'UNLIMITED', 0, 'YEARLY', false,
  '{"countsAsPresent": true, "minDurationDays": 1, "maxDurationDays": null, "noticePeriodDays": 1, "allowBackdated": false, "maxBackdateDays": 0, "allowFutureDated": true, "maxAdvanceDays": null, "allowHalfDay": false, "sandwichLeaveApplies": false, "sandwichWeeklyOffs": false, "sandwichHolidays": false, "restrictPrefixSuffixHoliday": false, "maxConsecutiveDays": null, "minGapBetweenRequestsDays": 0}'::jsonb,
  true, true, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "organizations" o
WHERE NOT EXISTS (
  SELECT 1 FROM "leave_types" t
  WHERE t."organizationId" = o."id" AND (t."code" = 'OD' OR lower(t."name") = 'on duty')
);

-- Late Mark Deduction: the payslip line for the company's late-mark rule. Its amount is 0 until the company sets a rule.
INSERT INTO "salary_components" (
  "id", "organizationId", "name", "code", "type", "calcType", "formula", "displayOrder", "isActive",
  "isSystemDefault", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::text, o."id", 'Late Mark Deduction', 'LATE_DEDUCTION', 'DEDUCTION', 'FORMULA',
  'ROUND(LATE_PENALTY_DAYS * (FULL_MONTH_GROSS / TOTAL_DAYS_IN_MONTH), 0)', 22, true, true,
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "organizations" o
WHERE NOT EXISTS (
  SELECT 1 FROM "salary_components" c WHERE c."organizationId" = o."id" AND c."code" = 'LATE_DEDUCTION'
);
