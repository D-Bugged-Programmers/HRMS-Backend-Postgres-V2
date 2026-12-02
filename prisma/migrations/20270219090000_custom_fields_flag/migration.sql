-- The company switch: OFF by default; a Super Admin turns it on per company in the Control Panel (Organization > Features).
INSERT INTO "cc_feature_flags" ("key","description","defaultValue","status","updatedAt") VALUES
('feature.custom_fields','Custom fields: the company adds its own employee profile fields. Off by default.','false','ACTIVE',now())
ON CONFLICT ("key") DO NOTHING;
