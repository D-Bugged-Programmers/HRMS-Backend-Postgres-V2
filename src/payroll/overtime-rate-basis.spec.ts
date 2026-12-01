import { AttendanceStatus } from '@prisma/client';
import { att, defaultComponents, defaultSettings, fixed, line, makeEngine, makeWorld, EMP, ORG } from './testing/engine-harness';
import { estimateOvertimeAmount } from '../overtime/overtime-basics';

// The company's overtime rate basis (Payroll Settings > Overtime): Basic or Basic + DA, per N hours / days a month.
// Basic 20,800 + DA 5,200; 2 approved hours at 2x = 4 weighted hours in January 2027.
const month = () =>
  Array.from({ length: 31 }, (_, i) => {
    const date = `2027-01-${String(i + 1).padStart(2, '0')}`;
    return att(date, new Date(`${date}T00:00:00Z`).getUTCDay() === 0 ? AttendanceStatus.WEEKLY_OFF : AttendanceStatus.PRESENT);
  });
const run = async (settings: Record<string, unknown>) => {
  const components = defaultComponents().map((c) => (c.code === 'DA' || c.code === 'OVERTIME_PAY' ? { ...c, isActive: true } : c));
  const w = makeWorld({
    settings: defaultSettings(settings),
    components,
    overrides: [fixed('BASIC', 20800), fixed('DA', 5200), fixed('SPECIAL_ALLOWANCE', 2600)],
    attendance: month(),
    overtime: [{ id: 'ot1', organizationId: ORG, employeeId: EMP, date: '2027-01-12', hours: 2, rateMultiplier: 2, status: 'APPROVED', type: 'REGULAR', compensationKey: null, payDays: 0 }],
  });
  const engine = makeEngine(w, '2027-02-10');
  const p = await engine.calc(1, 2027);
  engine.done();
  return line(p.earnings, 'OVERTIME_PAY');
};

describe('overtime rate basis', () => {
  it('default: full-month Basic / 208 per hour', async () => {
    expect(await run({})).toBe(400); // 4 x 20,800 / 208
  });
  it('Basic + DA, and a different number of hours a month', async () => {
    expect(await run({ overtimeRateComponents: ['BASIC', 'DA'] })).toBe(500); // 4 x 26,000 / 208
    expect(await run({ overtimeRateComponents: ['BASIC', 'DA'], overtimeHoursPerMonth: 260 })).toBe(400); // 4 x 26,000 / 260
  });
  it('any earning component the company picks, e.g. Basic + Special Allowance', async () => {
    expect(await run({ overtimeRateComponents: ['BASIC', 'SPECIAL_ALLOWANCE'] })).toBe(450); // 4 x 23,400 / 208
    expect(await run({ overtimeRateComponents: ['BASIC', 'DA', 'SPECIAL_ALLOWANCE'], overtimeHoursPerMonth: 240 })).toBe(477); // 4 x 28,600 / 240 = 476.67
  });
  it('the estimates use the same basis', () => {
    expect(estimateOvertimeAmount({ hours: 2, rateMultiplier: 2 }, 26000, { components: ['BASIC', 'DA'], hoursPerMonth: 260, daysPerMonth: 26 })).toBe(400);
    expect(estimateOvertimeAmount({ hours: 8, rateMultiplier: 2, compensationKey: 'PAY_1', payDays: 1 }, 26000, { components: ['BASIC', 'DA'], hoursPerMonth: 260, daysPerMonth: 26 })).toBe(1000);
  });
});

describe('overtime rule set with a fixed amount per hour', () => {
  it('pays hours x multiplier x the fixed amount instead of the salary rate', async () => {
    const components = defaultComponents().map((c) => (c.code === 'OVERTIME_PAY' ? { ...c, isActive: true } : c));
    const w = makeWorld({
      settings: defaultSettings({}),
      components,
      overrides: [fixed('BASIC', 20800)],
      attendance: month(),
      overtime: [{ id: 'ot1', organizationId: ORG, employeeId: EMP, date: '2027-01-12', hours: 2, rateMultiplier: 2, status: 'APPROVED', type: 'REGULAR', compensationKey: null, payDays: 0 }],
    });
    (w as unknown as { overtimeRuleSets?: unknown[] }).overtimeRuleSets = [
      { id: 'rs', name: 'Drivers', isActive: true, effectiveFrom: '2027-01-01', policy: {}, rates: { fixedHourlyAmount: 150 }, employeeIds: [EMP], departmentIds: [], employeeTypes: [], designations: [], organizationId: ORG },
    ];
    const engine = makeEngine(w, '2027-02-10');
    const p = await engine.calc(1, 2027);
    engine.done();
    expect(line(p.earnings, 'OVERTIME_PAY')).toBe(600); // 2 h x 2 x 150, not 4 x 20,800 / 208 = 400
  });
});

describe('overtime rule set with a flat amount per hour', () => {
  it('pays hours x the flat amount, without the multiplier', async () => {
    const components = defaultComponents().map((c) => (c.code === 'OVERTIME_PAY' ? { ...c, isActive: true } : c));
    const w = makeWorld({
      settings: defaultSettings({}),
      components,
      overrides: [fixed('BASIC', 20800)],
      attendance: month(),
      overtime: [{ id: 'ot1', organizationId: ORG, employeeId: EMP, date: '2027-01-12', hours: 2, rateMultiplier: 2, status: 'APPROVED', type: 'REGULAR', compensationKey: null, payDays: 0 }],
    });
    (w as unknown as { overtimeRuleSets?: unknown[] }).overtimeRuleSets = [
      { id: 'rs', name: 'Staff', isActive: true, effectiveFrom: '2027-01-01', policy: {}, rates: { payMode: 'FLAT', fixedHourlyAmount: 100 }, employeeIds: [EMP], departmentIds: [], employeeTypes: [], designations: [], organizationId: ORG },
    ];
    const engine = makeEngine(w, '2027-02-10');
    const p = await engine.calc(1, 2027);
    engine.done();
    expect(line(p.earnings, 'OVERTIME_PAY')).toBe(200); // 2 h x Rs 100, the 2x multiplier is not applied
  });
});
