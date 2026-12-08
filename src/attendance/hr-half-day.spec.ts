import { AttendanceService } from './attendance.service';

// "Always Present" turns a short day into Present, but not one HR marked Half Day by hand: the day's outcome says so.
const shiftConfig = { shiftStartTime: '09:00', shiftEndTime: '18:00', lateInThresholdMinutes: 15, earlyOutThresholdMinutes: 15, minHoursForPresent: 8, minHoursForHalfDay: 1, breakMinutes: 0, weeklyOffs: [0], crossesMidnight: false, timezone: 'Asia/Kolkata' };

const outcome = (halfDay: boolean) => {
  const service = Object.create(AttendanceService.prototype);
  const db = { holiday: { findFirst: async () => null }, leave: { findFirst: async () => null }, attendance: { findFirst: async () => null }, punch: { findFirst: async () => ({ halfDay }), count: async () => 2 } };
  return service.deriveDayOutcome(db, { organizationId: 'org', employeeId: 'e1', employeeDepartmentId: 'd1', dateStr: '2026-09-01', shiftConfig, inTime: new Date('2026-09-01T03:30:00Z'), outTime: halfDay ? new Date('2026-09-01T08:00:00Z') : new Date('2026-09-01T05:30:00Z') });
};

describe('a half day HR marked by hand', () => {
  it('is flagged', async () => {
    expect(await outcome(true)).toMatchObject({ status: 'HALF_DAY', hrHalfDay: true });
  });

  it('is not flagged on a full day entered by hand, which is Present even when the hours are short', async () => {
    const full = await outcome(false);
    expect(full.status).toBe('PRESENT');
    expect(full.hrHalfDay).toBeUndefined();
  });
});
