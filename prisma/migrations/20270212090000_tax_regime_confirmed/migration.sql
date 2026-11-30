-- Records whether a declaration's tax regime was actually chosen: the column's New default looked like a choice.
ALTER TABLE "employee_tax_declarations" ADD COLUMN "regimeConfirmed" BOOLEAN NOT NULL DEFAULT false;

-- Declarations saved before this are shown (and have been used) as having their regime. Whether each was really picked
-- cannot be told from the stored data, so they keep reading that way. No regime, amount or status changes.
UPDATE "employee_tax_declarations" SET "regimeConfirmed" = true;
