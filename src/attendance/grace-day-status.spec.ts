import { dayStatusFor, resolveShiftConfigFor } from './attendance-shift-config';

// Shift 10:00-19:00 with a 60 minute break and 8 hours for Present: the whole grace has to be forgiven, or anyone a few
// minutes late (but on time by the company's rule) is left short of the hours.
describe('day status within the late-in / early-out grace', () => {
  const department = { shiftStartTime: '10:00', shiftEndTime: '19:00', lateInThresholdMinutes: 15, earlyOutThresholdMinutes: 15, minHoursForPresent: 8, minHoursForHalfDay: 5, weeklyOffs: [0], breakMinutes: 60, crossesMidnight: false };
  const prefs = { attendanceRules: { lateInMinutes: 10, earlyOutMinutes: 10, minHoursForPresent: 8, minHoursForHalfDay: 5, lateArrivalCutoffMinutes: 16, lateArrivalOutcome: 'HALF_DAY' as const } };
  const config = resolveShiftConfigFor(department, null, prefs, 'UTC');
  const at = (t: string) => new Date(`2026-12-01T${t}:00Z`);
  const status = (i: string, o: string) =>
    dayStatusFor({ inTime: at(i), outTime: at(o), workDurationMinutes: (at(o).getTime() - at(i).getTime()) / 60000, shiftStart: at('10:00'), shiftEnd: at('19:00') }, config);

  it.each([['10:00', '19:00'], ['10:05', '19:00'], ['10:10', '19:00'], ['10:00', '18:50'], ['10:10', '18:50'], ['09:55', '18:55']])('%s-%s is Present', (i, o) => {
    expect(status(i, o)).toBe('PRESENT');
  });

  it.each([['10:11', '19:00'], ['10:00', '18:49'], ['09:30', '18:00']])('%s-%s is outside the grace and short of hours: Half Day', (i, o) => {
    expect(status(i, o)).toBe('HALF_DAY');
  });

  it('keeps the late cut-off and the hour minimums', () => {
    expect(status('10:17', '20:30')).toBe('HALF_DAY');
    expect(status('10:05', '15:00')).toBe('ABSENT');
    expect(status('10:05', '15:05')).toBe('HALF_DAY');
  });
});
