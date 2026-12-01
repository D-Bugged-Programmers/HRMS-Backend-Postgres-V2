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
