import { applyDayRules, halfLeaveDayOutcome, ShiftConfig } from './attendance-shift-config';

// A 9:00 to 18:00 shift; the middle is 13:30.
const at = (h: number, m = 0) => new Date(Date.UTC(2026, 0, 5, h, m));
const base = { flexible: false, lateInThresholdMinutes: 15, earlyOutThresholdMinutes: 15, minHoursForPresent: 8, minHoursForHalfDay: 4 } as ShiftConfig;
const config = applyDayRules(base, { attendanceRules: { halfDayLateInMinutes: 10, halfDayEarlyOutMinutes: 10, halfDayMinHours: 3.5 } } as any);
const run = (inTime: Date, outTime: Date | null, session: 'FIRST_HALF' | 'SECOND_HALF' | null, status = 'ABSENT') =>
  halfLeaveDayOutcome(
    { inTime, outTime, workDurationMinutes: outTime ? (outTime.getTime() - inTime.getTime()) / 60000 : 0, shiftStart: at(9), shiftEnd: at(18) },
    config,
    session,
    { status, isLate: true, isEarlyOut: true },
  );

describe('half-day leave day rules', () => {
  it('is not applied until the company sets a value', () => {
    expect(applyDayRules(base, {} as any).halfLeave).toBeUndefined();
  });

  it('first-half leave: late is measured from the middle of the shift', () => {
    expect(run(at(13, 40), at(18), 'FIRST_HALF')).toEqual({ status: 'HALF_DAY', isLate: false, isEarlyOut: false });
    expect(run(at(13, 41), at(18), 'FIRST_HALF').isLate).toBe(true);
  });

  it('second-half leave: leaving early is measured from the middle of the shift', () => {
    expect(run(at(9), at(13, 20), 'SECOND_HALF')).toEqual({ status: 'HALF_DAY', isLate: false, isEarlyOut: false });
    expect(run(at(9), at(13, 19), 'SECOND_HALF').isEarlyOut).toBe(true);
  });

  it('short of the minimum hours is Absent; a full Present day stays Present', () => {
    expect(run(at(9), at(12), 'SECOND_HALF', 'HALF_DAY').status).toBe('ABSENT');
    expect(run(at(9), at(18), 'SECOND_HALF', 'PRESENT').status).toBe('PRESENT');
  });

  it('with no punch-out only the arrival is judged', () => {
    expect(run(at(13, 35), null, 'FIRST_HALF', 'INCOMPLETE')).toEqual({ status: 'INCOMPLETE', isLate: false, isEarlyOut: true });
  });
});
