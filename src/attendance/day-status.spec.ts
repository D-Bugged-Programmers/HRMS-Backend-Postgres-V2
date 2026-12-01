import { dayStatusFor, resolveShiftConfig, type ShiftConfig } from './attendance-shift-config';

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
