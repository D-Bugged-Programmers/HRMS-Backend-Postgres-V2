-- How far back a comp-off can be claimed. Empty (the default) = no limit of its own: nothing changes for existing companies.
ALTER TABLE "payroll_settings" ADD COLUMN "compOffClaimWithinDays" INTEGER;
