import { AttendanceStatus } from '@prisma/client';
import { att, fixed, line, makeEngine, makeWorld } from './testing/engine-harness';
import { latePenaltyDays } from '../attendance/attendance-rules';

// The company's late-mark rule (attendance rules): the first N late marks of a month are free, each one after that
// costs part of a day's pay (full-month monthly earnings / days in the month) on the Late Mark Deduction line.
// January 2027 (31 days); the test structure pays 43,400 for a full month (Basic 31,000 + its allowances), so a day's pay = 1,400.
const month = (lateDays: number) =>
  Array.from({ length: 31 }, (_, i) => {
    const date = `2027-01-${String(i + 1).padStart(2, '0')}`;
    const sunday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
    return att(date, sunday ? AttendanceStatus.WEEKLY_OFF : AttendanceStatus.PRESENT, { isLate: !sunday && i < lateDays + 4 && i >= 4 });
  });
const run = async (lateDays: number, rules: Record<string, unknown> | null) => {
  const w = makeWorld({
    org: { attendancePayrollPrefs: rules ? { attendanceRules: rules } : null, timezone: 'Asia/Kolkata' },
    overrides: [fixed('BASIC', 31000)],
    attendance: month(lateDays),
  });
  const engine = makeEngine(w, '2027-02-10');
  const p = await engine.calc(1, 2027);
  engine.done();
  return line(p.deductions, 'LATE_DEDUCTION') ?? 0;
};

describe('late-mark deduction', () => {
  it('counts only the late marks beyond the free ones', () => {
    const rule = { latePenalty: { freePerMonth: 3, daysPerMark: 0.5 } };
    expect(latePenaltyDays(3, rule)).toBe(0);
    expect(latePenaltyDays(5, rule)).toBe(1);
    expect(latePenaltyDays(5, { latePenalty: null })).toBe(0);
  });
  it('payslip: 3 free, then half a day per late mark', async () => {
    const rule = { latePenalty: { freePerMonth: 3, daysPerMark: 0.5 } };
    expect(await run(3, rule)).toBe(0);
    expect(await run(5, rule)).toBe(1400); // (5 - 3) x 0.5 day x 1,400
  });
  it('no rule: no deduction, however many late marks', async () => {
    expect(await run(8, null)).toBe(0);
  });
});
