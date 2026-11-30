-- A dated roster: one entry per person and day (a shift or a rostered day off), drafted by the people who plan it and published to the employee.
CREATE TYPE "RosterEntryKind" AS ENUM ('SHIFT', 'DAY_OFF');

CREATE TABLE "roster_entries" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "kind" "RosterEntryKind" NOT NULL,
    "label" TEXT,
    "startTime" TEXT,
    "endTime" TEXT,
    "breakMinutes" INTEGER,
    "note" TEXT,
    "publishedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "roster_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "roster_entries_organizationId_employeeId_date_key" ON "roster_entries"("organizationId", "employeeId", "date");
CREATE INDEX "roster_entries_organizationId_date_idx" ON "roster_entries"("organizationId", "date");

ALTER TABLE "roster_entries" ADD CONSTRAINT "roster_entries_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "roster_entries" ADD CONSTRAINT "roster_entries_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "roster_entries" ADD CONSTRAINT "roster_entries_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "roster_entries" ADD CONSTRAINT "roster_entries_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
