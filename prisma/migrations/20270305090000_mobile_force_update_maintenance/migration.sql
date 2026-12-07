-- Force update and maintenance mode for the mobile app (Control Panel > Settings).
-- An app older than mobile.min_version_* is blocked until it is updated; blank means no forced update.
-- While platform.maintenance_mode is on, the apps show a maintenance screen and the API refuses HRMS requests with 503,
-- except for the HRMS accounts listed in platform.maintenance_bypass_emails.
INSERT INTO "cc_settings" ("key","value","type","restricted","description","updatedAt") VALUES
('mobile.min_version_android','""','string',false,'Oldest Android app version that may still be used (e.g. 1.0.20). Older apps must update before continuing. Blank = never force.',now()),
('mobile.min_version_ios','""','string',false,'Oldest iPhone app version that may still be used (e.g. 1.0.20). Older apps must update before continuing. Blank = never force.',now()),
('platform.maintenance_message','""','string',false,'Message shown on the maintenance screen. Blank = a standard "back soon" message.',now()),
('platform.maintenance_bypass_emails','""','string',false,'HRMS accounts (comma-separated emails) that can still sign in and use the apps during maintenance, e.g. for testing.',now())
ON CONFLICT ("key") DO NOTHING;

UPDATE "cc_settings"
SET "description" = 'Close the HRMS apps for maintenance: the mobile app shows a maintenance screen and the API refuses requests (except the bypass emails).', "updatedAt" = now()
WHERE "key" = 'platform.maintenance_mode';
