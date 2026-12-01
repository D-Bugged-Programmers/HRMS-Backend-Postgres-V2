-- The newest mobile app version in each store and its store link (Control Panel > Settings). The app shows an
-- "Update available" banner when it is older than the version set here; a blank version shows nothing.
INSERT INTO "cc_settings" ("key","value","type","restricted","description","updatedAt") VALUES
('mobile.latest_version_android','""','string',false,'Newest Android app version on Google Play (e.g. 1.0.21). Older apps show an "Update available" banner. Blank = no banner.',now()),
('mobile.latest_version_ios','""','string',false,'Newest iPhone app version on the App Store (e.g. 1.0.21). Older apps show an "Update available" banner. Blank = no banner.',now()),
('mobile.store_url_android','"https://play.google.com/store/apps/details?id=com.dbuggedprogrammers.hrms"','string',false,'Google Play link the Update button opens.',now()),
('mobile.store_url_ios','""','string',false,'App Store link the Update button opens (e.g. https://apps.apple.com/app/id123456789). Blank = no banner on iPhone.',now())
ON CONFLICT ("key") DO NOTHING;
