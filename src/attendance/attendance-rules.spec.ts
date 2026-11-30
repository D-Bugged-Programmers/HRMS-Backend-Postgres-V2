import { attendanceRulesProblem, DEFAULT_ATTENDANCE_RULES, latePenaltyDays, resolveAttendanceRules } from './attendance-rules';
import { resolveShiftConfig } from './attendance-shift-config';

describe('attendance rules', () => {
  it('nothing set: every rule off, corrections allowed with one approval', () => {
    expect(resolveAttendanceRules(null)).toEqual(DEFAULT_ATTENDANCE_RULES);
    expect(resolveAttendanceRules({})).toEqual(DEFAULT_ATTENDANCE_RULES);
  });

  it('reads what the company set', () => {
    const r = resolveAttendanceRules({
      attendanceRules: {
        regularizationEnabled: false,
        regularizationApprovalLevels: 2,
        latePenalty: { freePerMonth: 3, daysPerMark: 0.5 },
        lateArrivalCutoffMinutes: 60,
        lateArrivalOutcome: 'ABSENT',
        tardinessAlertLateMarks: 3,
        absenceAlertConsecutiveDays: 3,
      },
    });
    expect(r).toMatchObject({ regularizationEnabled: false, regularizationApprovalLevels: 2, lateArrivalCutoffMinutes: 60, lateArrivalOutcome: 'ABSENT', tardinessAlertLateMarks: 3, absenceAlertConsecutiveDays: 3 });
    expect(latePenaltyDays(4, r)).toBe(0.5);
  });

  it('refuses values that make no sense', () => {
    expect(attendanceRulesProblem({ regularizationApprovalLevels: 3 })).toMatch(/1 or 2/);
    expect(attendanceRulesProblem({ latePenalty: { freePerMonth: 3, daysPerMark: 0.3 } })).toMatch(/0.25, 0.5/);
    expect(attendanceRulesProblem({ latePenalty: { freePerMonth: -1, daysPerMark: 0.5 } })).toMatch(/0 to 31/);
    expect(attendanceRulesProblem({ lateArrivalCutoffMinutes: 0 })).toMatch(/1 to 720/);
    expect(attendanceRulesProblem({ lateArrivalOutcome: 'LATE' })).toMatch(/HALF_DAY or ABSENT/);
    expect(attendanceRulesProblem({ absenceAlertConsecutiveDays: 2.5 })).toMatch(/whole number/);
    expect(attendanceRulesProblem({ latePenalty: { freePerMonth: null, daysPerMark: null } })).toMatch(/enter the free late marks/);
    expect(attendanceRulesProblem({ latePenalty: null, lateArrivalCutoffMinutes: null })).toBeNull();
  });

  it('the shift carries the late-arrival cut-off only when the company set one', () => {
    expect(resolveShiftConfig(null, { attendanceRules: { lateArrivalCutoffMinutes: 60 } }).lateArrivalCutoffMinutes).toBe(60);
    expect(resolveShiftConfig(null, {}).lateArrivalCutoffMinutes).toBeUndefined();
  });
});
