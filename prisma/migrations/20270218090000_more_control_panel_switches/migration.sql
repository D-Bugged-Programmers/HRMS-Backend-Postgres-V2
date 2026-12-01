-- More Control Center switches, on for everyone by default so nothing changes until a Super Admin turns one off.
-- module.org_employment_statuses was already read by the apps but its row was never added, so it could not be switched.
-- The four feature switches also override the company's own setting (WFH, regularization, comp-off, leave encashment).
INSERT INTO "cc_feature_flags" ("key", "description", "defaultValue", "status", "updatedAt") VALUES
('module.org_employment_statuses', 'Organization: Employment Statuses', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.org_custom_fields', 'Organization: Custom Fields', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.org_access_control', 'Organization: Access Control', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.menu_executive_dashboard', 'Menu: Executive Dashboard', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.menu_hr_overview', 'Menu: HR Overview', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.menu_my_team', 'Menu: My Team', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.feature_wfh', 'Feature: Work From Home (overrides the company setting)', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.feature_regularization', 'Feature: Attendance regularization (overrides the company setting)', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.feature_comp_off', 'Feature: Comp-off', 'true', 'ACTIVE', CURRENT_TIMESTAMP),
('module.feature_leave_encashment', 'Feature: Leave encashment (overrides the company setting)', 'true', 'ACTIVE', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
