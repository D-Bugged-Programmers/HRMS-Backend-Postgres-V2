-- Earnings counted in the gratuity wages besides Basic and DA. Off for every existing component, so nothing changes
-- until it is switched on. Reverse: ALTER TABLE "salary_components" DROP COLUMN "countsTowardsGratuityWages";
ALTER TABLE "salary_components" ADD COLUMN "countsTowardsGratuityWages" BOOLEAN NOT NULL DEFAULT false;
