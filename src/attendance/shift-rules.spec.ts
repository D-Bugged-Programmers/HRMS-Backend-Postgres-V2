import { resolveShiftConfig } from './attendance-shift-config';
import {
  pickShiftRule,
  shiftDepartmentFor,
  type ShiftRuleLite,
} from './shift-rules';

const dept = {
  id: 'd1',
  shiftStartTime: '09:30',
  shiftEndTime: '18:30',
  lateInThresholdMinutes: 15,
  earlyOutThresholdMinutes: 15,
  minHoursForPresent: 7,
  minHoursForHalfDay: 4,
  weeklyOffs: [0],
  breakMinutes: 60,
  crossesMidnight: false,
};
const rule = (o: Partial<ShiftRuleLite>): ShiftRuleLite => ({
  gender: 'FEMALE',
  startTime: '10:00',
  endTime: '18:00',
  breakMinutes: null,
  departmentIds: [],
  isActive: true,
  ...o,
});

describe('shift rules', () => {
  it('leaves the department shift alone when no rule matches', () => {
    expect(shiftDepartmentFor(dept, { gender: 'MALE' }, [rule({})])).toBe(dept);
    expect(shiftDepartmentFor(dept, { gender: null }, [rule({})])).toBe(dept);
  });
  it('lays the timing of a matching rule over the department', () => {
    const out = shiftDepartmentFor(dept, { gender: 'FEMALE' }, [rule({})])!;
    expect(out.shiftStartTime).toBe('10:00');
    expect(out.shiftEndTime).toBe('18:00');
    expect(out.breakMinutes).toBe(60);
    expect(out.weeklyOffs).toEqual([0]);
  });
  it('a department rule beats a company-wide one; inactive rules are ignored', () => {
    const wide = rule({ startTime: '10:00' });
    const narrow = rule({ startTime: '11:00', departmentIds: ['d1'] });
    expect(
      pickShiftRule([wide, narrow], { gender: 'FEMALE', departmentId: 'd1' }),
    ).toBe(narrow);
    expect(
      pickShiftRule([wide, narrow], { gender: 'FEMALE', departmentId: 'd2' }),
    ).toBe(wide);
    expect(
      pickShiftRule([{ ...wide, isActive: false }], {
        gender: 'FEMALE',
        departmentId: 'd1',
      }),
    ).toBeNull();
  });
  it('a rule that names a person beats gender rules and applies whatever their gender', () => {
    const wide = rule({ startTime: '10:00' });
    const named = rule({
      gender: null,
      startTime: '07:00',
      endTime: '15:00',
      employeeIds: ['e9'],
    });
    expect(
      pickShiftRule([wide, named], {
        id: 'e9',
        gender: 'FEMALE',
        departmentId: 'd1',
      }),
    ).toBe(named);
    expect(
      pickShiftRule([wide, named], {
        id: 'e9',
        gender: 'MALE',
        departmentId: 'd1',
      }),
    ).toBe(named);
    expect(
      pickShiftRule([wide, named], {
        id: 'e1',
        gender: 'FEMALE',
        departmentId: 'd1',
      }),
    ).toBe(wide);
    expect(pickShiftRule([named], { id: 'e1', gender: 'FEMALE' })).toBeNull();
    expect(
      shiftDepartmentFor(dept, { id: 'e9', gender: 'MALE' }, [named])!
        .shiftStartTime,
    ).toBe('07:00');
  });
  it('marks a shift that ends before it starts as crossing midnight', () => {
    expect(
      shiftDepartmentFor(dept, { gender: 'FEMALE' }, [
        rule({ startTime: '22:00', endTime: '06:00' }),
      ])!.crossesMidnight,
    ).toBe(true);
  });
  it('without a department, a matching rule is laid over the company default', () => {
    expect(shiftDepartmentFor(null, { gender: 'FEMALE' }, [rule({})])).toMatchObject({ ruleOverCompanyDefault: true });
    expect(shiftDepartmentFor(null, { gender: 'MALE' }, [rule({})])).toBeNull();
  });
});

describe('a rule for a person with no department', () => {
  it('lays the rule timing over the company default shift', () => {
    const rule = { gender: null, employeeIds: ['p1'], startTime: '10:00', endTime: '19:00', breakMinutes: null, departmentIds: [], isActive: true };
    const dept = shiftDepartmentFor(null, { id: 'p1', gender: null, departmentId: null }, [rule]);
    const cfg = resolveShiftConfig(dept as never, { defaultShiftStartTime: '09:30', defaultShiftEndTime: '18:30', defaultLateInThresholdMinutes: 15 });
    expect(cfg.shiftStartTime).toBe('10:00');
    expect(cfg.shiftEndTime).toBe('19:00');
    expect(cfg.lateInThresholdMinutes).toBe(15);
    // Nobody named, no department: the company default.
    expect(resolveShiftConfig(shiftDepartmentFor(null, { id: 'p2', gender: null, departmentId: null }, [rule]) as never, { defaultShiftStartTime: '09:30' }).shiftStartTime).toBe('09:30');
  });
});

describe('a person on their own work schedule', () => {
  const schedule = { startTime: '10:00', endTime: '19:00', breakMinutes: 45, workingDays: [1, 2, 3, 4, 5, 6], alternateWeeklyOffs: [], isFlexible: false, flexFullDayHours: null, flexHalfDayHours: null };
  const dept = { id: 'd1', shiftStartTime: '09:30', shiftEndTime: '18:30', lateInThresholdMinutes: 10, earlyOutThresholdMinutes: 10, minHoursForPresent: 8, minHoursForHalfDay: 4, weeklyOffs: [0, 6], breakMinutes: 60, crossesMidnight: false };
  it('follows the schedule instead of the department, keeping the department thresholds', () => {
    const cfg = resolveShiftConfig(shiftDepartmentFor(dept, { id: 'p', departmentId: 'd1', workSchedule: schedule }, []) as never, {});
    expect(cfg).toMatchObject({ shiftStartTime: '10:00', shiftEndTime: '19:00', breakMinutes: 45, lateInThresholdMinutes: 10 });
    expect(cfg.weeklyOffs).toEqual([0]);
  });
  it('a gender rule does not override it, a rule naming the person does', () => {
    const gender = { gender: 'FEMALE' as const, employeeIds: [], startTime: '09:00', endTime: '17:00', breakMinutes: null, departmentIds: [], isActive: true };
    const named = { gender: null, employeeIds: ['p'], startTime: '11:00', endTime: '20:00', breakMinutes: null, departmentIds: [], isActive: true };
    const person = { id: 'p', gender: 'FEMALE' as const, departmentId: 'd1', workSchedule: schedule };
    expect(resolveShiftConfig(shiftDepartmentFor(dept, person, [gender]) as never, {}).shiftStartTime).toBe('10:00');
    expect(resolveShiftConfig(shiftDepartmentFor(dept, person, [named]) as never, {}).shiftStartTime).toBe('11:00');
  });
  it('without a department, the schedule is laid over the company default', () => {
    const cfg = resolveShiftConfig(shiftDepartmentFor(null, { id: 'p', workSchedule: schedule }, []) as never, { defaultLateInThresholdMinutes: 20 });
    expect(cfg).toMatchObject({ shiftStartTime: '10:00', lateInThresholdMinutes: 20 });
    expect(cfg.weeklyOffs).toEqual([0]);
  });
});
