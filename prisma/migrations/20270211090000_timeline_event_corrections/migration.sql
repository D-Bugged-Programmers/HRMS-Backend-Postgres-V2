-- Corrects how existing Career Timeline rows are labelled and filed. Nothing is deleted or added, and no date, description,
-- person or status changes.

-- Live tracking being switched on or off was filed under Attendance & Leave; it belongs under Employment.
UPDATE "employee_timeline" SET "category" = 'EMPLOYMENT'
WHERE "eventKey" IN ('FIELD_TRACKING_ENABLED', 'FIELD_TRACKING_DISABLED') AND "category" = 'ATTENDANCE_LEAVE';

-- Raising a comp-off claim and rejecting one were both recorded as "Comp-Off Granted". Each of these two sentences was only
-- ever written by that one step (a claim has always started as pending), so the rows can be told apart exactly.
UPDATE "employee_timeline" SET "eventKey" = 'COMP_OFF_REQUESTED', "title" = 'Comp-Off Requested'
WHERE "eventKey" = 'COMP_OFF_GRANTED' AND "title" = 'Comp-Off Granted' AND "description" LIKE 'Comp-off earned for %';

UPDATE "employee_timeline" SET "eventKey" = 'COMP_OFF_REJECTED', "title" = 'Comp-Off Rejected'
WHERE "eventKey" = 'COMP_OFF_GRANTED' AND "title" = 'Comp-Off Granted' AND "description" = 'Comp-off request rejected.';
