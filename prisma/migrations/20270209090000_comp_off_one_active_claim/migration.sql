-- One active comp-off claim per person and worked day. "Active" is every status except REJECTED (the existing rule: a rejected claim may
-- be submitted again; pending, approved, used and expired ones all count). The database is the final authority, so two requests sent at
-- the same moment cannot both be created.
--
-- Existing duplicates are never deleted or changed here. If any exist, this stops with a message and nothing is applied: have HR decide
-- which claim to keep (reject the other through the app), then run the migration again. To list them:
--   SELECT "organizationId", "employeeId", "earnedForDate", count(*) AS claims, array_agg(id ORDER BY "createdAt") AS ids,
--          array_agg(status ORDER BY "createdAt") AS statuses
--   FROM "comp_offs" WHERE status <> 'REJECTED'
--   GROUP BY "organizationId", "employeeId", "earnedForDate" HAVING count(*) > 1;
DO $$
DECLARE duplicates integer;
BEGIN
  SELECT count(*) INTO duplicates FROM (
    SELECT 1 FROM "comp_offs" WHERE "status" <> 'REJECTED'
    GROUP BY "organizationId", "employeeId", "earnedForDate" HAVING count(*) > 1
  ) d;
  IF duplicates > 0 THEN
    RAISE EXCEPTION 'Cannot add the comp-off uniqueness rule: % employee/date combination(s) already have more than one active comp-off claim. Resolve them first (see the query in this migration file), then run it again.', duplicates;
  END IF;
END $$;

CREATE UNIQUE INDEX "comp_offs_one_active_claim_per_day" ON "comp_offs"("organizationId", "employeeId", "earnedForDate") WHERE "status" <> 'REJECTED';
