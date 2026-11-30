-- Privilege Leave (PL) becomes a built-in leave type, like Earned Leave (leave-type-defaults.ts).
-- Additive only: nothing is deleted or overwritten.

-- A company that already has a PL row: that row is its built-in Privilege Leave (codes are unique per company).
UPDATE "leave_types" SET "isSystemDefault" = true WHERE "code" = 'PL';

-- Every other company gets Privilege Leave with the same starting settings a new company gets: quota 0, so nothing is
-- credited until the company sets its rules (or switches it off on the Leave Types page). Skipped where a leave type
-- with that name already exists under another code.
INSERT INTO "leave_types" (
  "id", "organizationId", "name", "code", "description", "color", "isActive", "isPaid", "displayOrder",
  "allocationType", "annualQuota", "accrualFrequency", "prorateOnJoining", "rules", "carryForward", "encashment",
  "isSystemDefault", "showInLeaveTracker", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::text, o."id", 'Privilege Leave', 'PL', 'Annual privilege leave.', '#0ea5e9', true, true, 2,
  'FIXED_ANNUAL', 0, 'YEARLY', true,
  '{"minDurationDays": 0.5, "maxDurationDays": null, "noticePeriodDays": 2, "allowBackdated": false, "maxBackdateDays": 0, "allowFutureDated": true, "maxAdvanceDays": null, "allowHalfDay": true, "sandwichLeaveApplies": false, "sandwichWeeklyOffs": false, "sandwichHolidays": false, "restrictPrefixSuffixHoliday": false, "maxConsecutiveDays": null, "minGapBetweenRequestsDays": 0}'::jsonb,
  '{"allowed": true, "maxDays": 10, "expiryMonths": 12}'::jsonb,
  '{"allowed": true, "maxDaysPerYear": 10, "minBalanceToRetain": 5}'::jsonb,
  true, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "organizations" o
WHERE NOT EXISTS (
  SELECT 1 FROM "leave_types" t
  WHERE t."organizationId" = o."id" AND (t."code" = 'PL' OR lower(t."name") = 'privilege leave')
);
