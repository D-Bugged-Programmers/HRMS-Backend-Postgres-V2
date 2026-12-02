import { applyDayRules, dayStatusFor, resolveShiftConfig, resolveShiftConfigFor, type ShiftConfig } from './attendance-shift-config';
import { attendanceRulesProblem } from './attendance-rules';

// Mitva-style day: 10:00-19:00, 1 h unpaid break, 8 h for Present, 4 h for Half Day, 10 min grace, 60 min cut-off.
const cfg = (over: Partial<ShiftConfig> = {}): ShiftConfig => ({
  shiftStartTime: '10:00',
  shiftEndTime: '19:00',
  lateInThresholdMinutes: 10,
  earlyOutThresholdMinutes: 10,
  minHoursForPresent: 8,
  minHoursForHalfDay: 4,
  weeklyOffs: [],
  breakMinutes: 60,
  crossesMidnight: false,
  lateArrivalCutoffMinutes: 60,
  lateArrivalOutcome: 'HALF_DAY',
  lateWithinCutoffPresent: true,
  ...over,
});
const at = (hhmm: string) => new Date(`2026-12-02T${hhmm}:00Z`);
const day = (inT: string, outT: string, c = cfg()) =>
  dayStatusFor(
    {
      inTime: at(inT),
      outTime: at(outT),
      workDurationMinutes: (at(outT).getTime() - at(inT).getTime()) / 60000,
      shiftStart: at('10:00'),
      shiftEnd: at('19:00'),
    },
    c,
  );

describe('dayStatusFor (late arrival within the cut-off)', () => {
  it('on time and a full day is Present', () => expect(day('09:58', '19:00')).toBe('PRESENT'));
  it('within the grace, staying to the end, is Present', () => expect(day('10:08', '19:00')).toBe('PRESENT'));
  it('late but within the cut-off, staying to the end, is Present', () => {
    expect(day('10:30', '19:00')).toBe('PRESENT');
    expect(day('11:00', '19:00')).toBe('PRESENT');
  });
  it('late within the cut-off but leaving early is judged on hours', () => expect(day('10:30', '18:00')).toBe('HALF_DAY'));
  it('leaving within the early-out grace still counts as staying to the end', () => expect(day('10:30', '18:52')).toBe('PRESENT'));
  it('after the cut-off is Half Day however long they stay', () => expect(day('11:01', '20:00')).toBe('HALF_DAY'));
  it('with the rule off, a late arrival short of the hours is Half Day', () =>
    expect(day('10:30', '19:00', cfg({ lateWithinCutoffPresent: false }))).toBe('HALF_DAY'));
  it('without a cut-off the rule does nothing', () =>
    expect(day('10:30', '19:00', cfg({ lateArrivalCutoffMinutes: null }))).toBe('HALF_DAY'));
  it('a flexible shift is judged on hours only', () => expect(day('11:30', '20:30', cfg({ flexible: true }))).toBe('PRESENT'));
});

describe('resolveShiftConfig carries the rule', () => {
  it('passes lateWithinCutoffPresent with the cut-off from the company rules', () => {
    const c = resolveShiftConfig(null, { attendanceRules: { lateArrivalCutoffMinutes: 60, lateWithinCutoffPresent: true } } as never);
    expect(c.lateArrivalCutoffMinutes).toBe(60);
    expect(c.lateWithinCutoffPresent).toBe(true);
  });
});

describe('company day rules (Attendance rules)', () => {
  const schedule = cfg({ lateInThresholdMinutes: 15, earlyOutThresholdMinutes: 15, minHoursForPresent: 8, minHoursForHalfDay: 4, lateArrivalCutoffMinutes: null, lateWithinCutoffPresent: false });
  const prefs = (r: Record<string, unknown>) => ({ attendanceRules: r }) as never;

  it('replaces the schedule values that are set and keeps the ones left blank', () => {
    const c = applyDayRules(schedule, prefs({ lateInMinutes: 10, minHoursForHalfDay: 5 }));
    expect(c.lateInThresholdMinutes).toBe(10);
    expect(c.minHoursForHalfDay).toBe(5);
    expect(c.earlyOutThresholdMinutes).toBe(15);
    expect(c.minHoursForPresent).toBe(8);
  });

  it('changes the outcome: 10:12 is late with a 10 minute grace, and 4.5 hours is a Half Day with a 4 hour minimum but Absent with 5', () => {
    const late = (rules: Record<string, unknown>) => applyDayRules(schedule, prefs(rules)).lateInThresholdMinutes;
    expect(late({})).toBe(15);
    expect(late({ lateInMinutes: 10 })).toBe(10);
    const shortDay = { inTime: at('10:00'), outTime: at('14:30'), workDurationMinutes: 270, shiftStart: at('10:00'), shiftEnd: at('19:00') };
    expect(dayStatusFor(shortDay, applyDayRules(schedule, prefs({})))).toBe('HALF_DAY');
    expect(dayStatusFor(shortDay, applyDayRules(schedule, prefs({ minHoursForHalfDay: 5 })))).toBe('ABSENT');
  });

  it('leaves a flexible shift on its own hours, and never lets Half Day reach the Present minimum', () => {
    const flex = cfg({ flexible: true, minHoursForPresent: 9, minHoursForHalfDay: 4.5 });
    expect(applyDayRules(flex, prefs({ minHoursForPresent: 7, minHoursForHalfDay: 3 }))).toEqual(flex);
    const c = applyDayRules(schedule, prefs({ minHoursForHalfDay: 9 }));
    expect([c.minHoursForPresent, c.minHoursForHalfDay]).toEqual([8, 4]);
  });

  it('is applied where each person\'s shift is worked out, but not in the company defaults that departments copy', () => {
    const p = prefs({ lateInMinutes: 5 });
    expect(resolveShiftConfigFor(null, {}, p).lateInThresholdMinutes).toBe(5);
    expect(resolveShiftConfig(null, p).lateInThresholdMinutes).not.toBe(5);
  });

  it('refuses a save with a Half Day minimum that is not below the Present minimum, or out-of-range values', () => {
    expect(attendanceRulesProblem({ minHoursForPresent: 8, minHoursForHalfDay: 8 })).toMatch(/less than/);
    expect(attendanceRulesProblem({ lateInMinutes: -1 })).toMatch(/whole number/);
    expect(attendanceRulesProblem({ minHoursForPresent: 30 })).toMatch(/0.5 to 24/);
    expect(attendanceRulesProblem({ lateInMinutes: 10, earlyOutMinutes: 10, minHoursForPresent: 8, minHoursForHalfDay: 4 })).toBeNull();
  });
});
