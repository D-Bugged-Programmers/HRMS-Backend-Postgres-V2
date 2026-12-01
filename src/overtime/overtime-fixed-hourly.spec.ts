import { OvertimeType } from '@prisma/client';
import { computeAttendanceSummary } from '../payroll/attendance-summary';
import { fixedHourlyAmountOf, sanitizeRuleSetRates } from './overtime-rule-sets';

describe('overtime at a fixed amount per hour', () => {
  it('pays fixed-rate records hours x multiplier x amount, outside the salary-based weighted hours', () => {
    const s = computeAttendanceSummary(
      [],
      [],
      [
        { hours: 2, type: OvertimeType.REGULAR, rateMultiplier: 2, fixedHourlyAmount: 150 },
        { hours: 3, type: OvertimeType.REGULAR, rateMultiplier: 2 },
        { hours: 8, type: OvertimeType.HOLIDAY, rateMultiplier: 2, fixedHourlyAmount: 150, compensationKey: 'ONE_DAY', payDays: 1 },
      ],
      11,
      2026,
    );
    expect(s.overtimeFixedPay).toBe(600); // 2 h x 2 x 150
    expect(s.overtimeWeightedHours).toBe(6); // only the salary-based record: 3 h x 2
    expect(s.overtimeDayPayDays).toBe(1); // day-paid work stays day-paid
  });

  it('reads and validates the rule set amount', () => {
    expect(fixedHourlyAmountOf({ rates: { fixedHourlyAmount: 150, REGULAR: 2 } })).toBe(150);
    expect(fixedHourlyAmountOf({ rates: { REGULAR: 2 } })).toBeNull();
    expect(fixedHourlyAmountOf(null)).toBeNull();
    expect(sanitizeRuleSetRates({ fixedHourlyAmount: 150.555 }, 2)).toEqual({ fixedHourlyAmount: 150.56 });
    expect(sanitizeRuleSetRates({ fixedHourlyAmount: '' }, 2)).toBeNull();
    expect(() => sanitizeRuleSetRates({ fixedHourlyAmount: 0 }, 2)).toThrow();
    expect(() => sanitizeRuleSetRates({ fixedHourlyAmount: -5 }, 2)).toThrow();
  });
});

describe('overtime at a flat amount per hour (no multiplier)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fixedOvertimeRateOf } = require('./overtime-rule-sets') as typeof import('./overtime-rule-sets');
  const flat = { rates: { payMode: 'FLAT', fixedHourlyAmount: 100, flatHolidayAmount: 150 } };

  it('pays the flat amount as entered, per type, falling back to the weekday amount', () => {
    expect(fixedOvertimeRateOf(flat, 'REGULAR')).toEqual({ amount: 100, flat: true });
    expect(fixedOvertimeRateOf(flat, 'HOLIDAY')).toEqual({ amount: 150, flat: true });
    expect(fixedOvertimeRateOf(flat, 'WEEKEND')).toEqual({ amount: 100, flat: true });
    expect(fixedOvertimeRateOf({ rates: { fixedHourlyAmount: 50 } }, 'REGULAR')).toEqual({ amount: 50, flat: false });
    expect(fixedOvertimeRateOf({ rates: { REGULAR: 2 } }, 'REGULAR')).toBeNull();
  });

  it('ignores the multiplier for flat records in the payroll summary', () => {
    const s = computeAttendanceSummary(
      [],
      [],
      [
        { hours: 3, type: OvertimeType.REGULAR, rateMultiplier: 2, fixedHourlyAmount: 75, fixedIsFlat: true },
        { hours: 2, type: OvertimeType.REGULAR, rateMultiplier: 2, fixedHourlyAmount: 50 },
      ],
      11,
      2026,
    );
    expect(s.overtimeFixedPay).toBe(425); // 3 x 75 flat + 2 x 2 x 50
  });

  it('validates the flat settings', () => {
    expect(sanitizeRuleSetRates({ payMode: 'FLAT', fixedHourlyAmount: 100, flatNightAmount: 120 }, 2)).toEqual({ fixedHourlyAmount: 100, payMode: 'FLAT', flatNightAmount: 120 });
    expect(() => sanitizeRuleSetRates({ payMode: 'FLAT' }, 2)).toThrow();
    expect(() => sanitizeRuleSetRates({ payMode: 'OTHER', fixedHourlyAmount: 100 }, 2)).toThrow();
    // Multiplier mode drops the flat-only amounts.
    expect(sanitizeRuleSetRates({ fixedHourlyAmount: 50, flatHolidayAmount: 150 }, 2)).toEqual({ fixedHourlyAmount: 50 });
  });
});
