-- Leave types limited to work locations / grades ([] = everyone). Additive.
ALTER TABLE "leave_types" ADD COLUMN "applicableWorkLocations" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "leave_types" ADD COLUMN "applicableGrades" JSONB NOT NULL DEFAULT '[]';
