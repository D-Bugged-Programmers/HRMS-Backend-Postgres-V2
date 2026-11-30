-- A person's own work schedule (null = follow the department's). Additive: no existing row changes.
ALTER TABLE "users" ADD COLUMN "workScheduleId" TEXT;
ALTER TABLE "users" ADD CONSTRAINT "users_workScheduleId_fkey" FOREIGN KEY ("workScheduleId") REFERENCES "work_schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "users_workScheduleId_idx" ON "users"("workScheduleId");
