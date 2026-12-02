import { AccrualFrequency } from '@prisma/client';
import {
  accrualSchedule,
  annualEntitlement,
  buildPeriods,
  dueCredits,
  nextCredit,
  periodMonthsOf,
  planAccrual,
  AccrualRule,
} from './leave-accrual';
import { leaveYearBounds } from './leave-year';

const APRIL = { startMonth: 4, anchorYear: 2027 };
const y2027 = leaveYearBounds(2027, APRIL); // 1 Apr 2027 - 31 Mar 2028
const ext2026 = leaveYearBounds(2026, APRIL); // 1 Jan 2026 - 31 Mar 2027 (15 months)
const CAL2026 = leaveYearBounds(2026, { startMonth: 1, anchorYear: null });

const rule = (over: Partial<AccrualRule> = {}): AccrualRule => ({
  annualQuota: 18,
  accrualFrequency: AccrualFrequency.MONTHLY,
  accrualAmountPerCycle: 0,
  accrueAt: 'END',
  prorate: true,
  ...over,
});

describe('buildPeriods', () => {
  it('monthly: 12 periods, each a calendar month, the last ending on the year end', () => {
    const p = buildPeriods(y2027, AccrualFrequency.MONTHLY);
    expect(p).toHaveLength(12);
    expect(p[0]).toMatchObject({ start: '2027-04-01', end: '2027-04-30' });
    expect(p[11]).toMatchObject({ start: '2028-03-01', end: '2028-03-31' });
  });
  it('quarterly and half-yearly', () => {
    expect(
      buildPeriods(y2027, AccrualFrequency.QUARTERLY).map((x) => x.start),
    ).toEqual(['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']);
    const h = buildPeriods(y2027, AccrualFrequency.HALF_YEARLY);
    expect(h).toHaveLength(2);
    expect(h[0].end).toBe('2027-09-30');
    expect(h[1].end).toBe('2028-03-31');
  });
  it('the 15-month extended year: monthly gives 15, half-yearly ends with a 3-month period', () => {
    expect(buildPeriods(ext2026, AccrualFrequency.MONTHLY)).toHaveLength(15);
    const h = buildPeriods(ext2026, AccrualFrequency.HALF_YEARLY);
    expect(h.map((x) => x.months)).toEqual([6, 6, 3]);
    expect(h[2]).toMatchObject({ start: '2027-01-01', end: '2027-03-31' });
  });
  it('period lengths', () => {
    expect(periodMonthsOf(AccrualFrequency.BI_MONTHLY)).toBe(2);
    expect(periodMonthsOf(AccrualFrequency.YEARLY)).toBe(12);
  });
});

describe('accrualSchedule - full-year employee', () => {
  it('18 days a year, monthly: 1.5 a month, 18 in total', () => {
    const s = accrualSchedule(rule(), y2027, '2020-01-01');
    expect(s.every((c) => c.days === 1.5)).toBe(true);
    expect(annualEntitlement(rule(), y2027, '2020-01-01')).toBe(18);
  });
  it('quarterly 4.5, half-yearly 9', () => {
    expect(
      accrualSchedule(
        rule({ accrualFrequency: AccrualFrequency.QUARTERLY }),
        y2027,
        '2020-01-01',
      ).map((c) => c.days),
    ).toEqual([4.5, 4.5, 4.5, 4.5]);
    expect(
      accrualSchedule(
        rule({ accrualFrequency: AccrualFrequency.HALF_YEARLY }),
        y2027,
        '2020-01-01',
      ).map((c) => c.days),
    ).toEqual([9, 9]);
  });
  it('the extended 15-month year still earns just the yearly quota: 18, not 22.5', () => {
    expect(annualEntitlement(rule(), ext2026, '2020-01-01')).toBe(18);
  });
  it('credits always add up to the entitlement even when a period does not divide evenly', () => {
    // 20 days / 12 months = 1.6667 a month
    const r = rule({ annualQuota: 20 });
    const s = accrualSchedule(r, y2027, '2020-01-01');
    expect(s.reduce((a, c) => a + c.days, 0)).toBeCloseTo(20, 2);
    expect(annualEntitlement(r, y2027, '2020-01-01')).toBe(20);
    expect(s[0].days).toBe(1.67);
  });
  it('an explicit amount per cycle overrides the quota: 2 a month = 24', () => {
    expect(
      annualEntitlement(
        rule({ accrualAmountPerCycle: 2 }),
        y2027,
        '2020-01-01',
      ),
    ).toBe(24);
  });
});

describe('accrualSchedule - joining mid-year (15th rule)', () => {
  it('joins 20 Jul 2027 in an April year: counted from August, 8 months x 1.5 = 12', () => {
    const s = accrualSchedule(rule(), y2027, '2027-07-20');
    expect(s.slice(0, 4).every((c) => c.days === 0)).toBe(true); // Apr-Jul
    expect(s[4].days).toBe(1.5); // August
    expect(annualEntitlement(rule(), y2027, '2027-07-20')).toBe(12);
  });
  it('joining on the 15th counts the joining month: 9 months = 13.5', () => {
    expect(annualEntitlement(rule(), y2027, '2027-07-15')).toBe(13.5);
  });
  it('quarterly: the partial first quarter is credited for the months counted', () => {
    const r = rule({ accrualFrequency: AccrualFrequency.QUARTERLY });
    // joins 20 Aug -> counted from September: 1 month of the Jul-Sep quarter = 1.5
    const s = accrualSchedule(r, y2027, '2027-08-20');
    expect(s.map((c) => c.days)).toEqual([0, 1.5, 4.5, 4.5]);
  });
  it('prorate off: counted from the start of the year', () => {
    expect(
      annualEntitlement(rule({ prorate: false }), y2027, '2027-08-20'),
    ).toBe(18);
  });
  it('joined before the year: nothing prorated', () => {
    expect(annualEntitlement(rule(), y2027, '2026-02-02')).toBe(18);
  });
});

describe('due and next credits', () => {
  it('END: the April credit is due on 30 April, not before', () => {
    const r = rule();
    expect(
      dueCredits(r, y2027, '2020-01-01', '2027-04-29', new Set()),
    ).toHaveLength(0);
    expect(
      dueCredits(r, y2027, '2020-01-01', '2027-04-30', new Set()),
    ).toHaveLength(1);
    expect(
      dueCredits(r, y2027, '2020-01-01', '2027-06-30', new Set()),
    ).toHaveLength(3);
  });
  it('START: the April credit is due on 1 April', () => {
    const r = rule({ accrueAt: 'START' });
    expect(
      dueCredits(r, y2027, '2020-01-01', '2027-04-01', new Set()),
    ).toHaveLength(1);
  });
  it('a credit already recorded is not due again (idempotent)', () => {
    const r = rule();
    const done = new Set(['2027-04-01', '2027-05-01']);
    const due = dueCredits(r, y2027, '2020-01-01', '2027-06-30', done);
    expect(due.map((c) => c.period.start)).toEqual(['2027-06-01']);
  });
  it('a server that was down catches up every missed period', () => {
    expect(
      dueCredits(rule(), y2027, '2020-01-01', '2027-09-30', new Set()),
    ).toHaveLength(6);
  });
  it('next credit: the first one not yet due', () => {
    const n = nextCredit(rule(), y2027, '2020-01-01', '2027-06-10');
    expect(n).toMatchObject({ dueOn: '2027-06-30', days: 1.5 });
    expect(nextCredit(rule(), y2027, '2020-01-01', '2028-03-31')).toBeNull();
  });
});

describe('calendar year, January start', () => {
  it('monthly credits are due month by month', () => {
    const s = accrualSchedule(rule(), CAL2026, '2020-01-01');
    expect(s).toHaveLength(12);
    expect(s[0].dueOn).toBe('2026-01-31');
    expect(s[11].dueOn).toBe('2026-12-31');
  });
});

describe('joining-anniversary basis', () => {
  const anniv = (over: Partial<AccrualRule> = {}) =>
    rule({
      basis: 'JOINING_ANNIVERSARY',
      accrualFrequency: AccrualFrequency.QUARTERLY,
      annualQuota: 6,
      ...over,
    });

  it('cycles run from the joining date, not the leave year', () => {
    const s = accrualSchedule(
      anniv({ accrueAt: 'START' }),
      CAL2026,
      '2025-02-12',
    );
    expect(s.map((c) => c.dueOn)).toEqual([
      '2026-02-12',
      '2026-05-12',
      '2026-08-12',
      '2026-11-12',
    ]);
    expect(s.every((c) => c.days === 1.5)).toBe(true);
  });

  it('END timing credits on the last day of each cycle', () => {
    const s = accrualSchedule(anniv(), CAL2026, '2025-02-12');
    expect(s.map((c) => c.period.end)).toEqual([
      '2026-02-11',
      '2026-05-11',
      '2026-08-11',
      '2026-11-11',
    ]);
  });

  it('a joiner is credited a full cycle - no joining proration', () => {
    const s = accrualSchedule(
      anniv({ accrueAt: 'START' }),
      CAL2026,
      '2026-02-10',
    );
    expect(s[0]).toMatchObject({ dueOn: '2026-02-10', days: 1.5 });
  });

  it('nothing before the joining date', () => {
    const s = accrualSchedule(
      anniv({ accrueAt: 'START' }),
      CAL2026,
      '2026-10-20',
    );
    expect(s.map((c) => c.dueOn)).toEqual(['2026-10-20']);
  });

  it('a 31st clamps to a short month without drifting later cycles', () => {
    const s = accrualSchedule(
      anniv({ accrualFrequency: AccrualFrequency.MONTHLY, accrueAt: 'START' }),
      CAL2026,
      '2025-12-31',
    );
    const due = s.map((c) => c.dueOn);
    expect(due.slice(0, 4)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
  });

  it('a per-cycle amount overrides the quota split', () => {
    const s = accrualSchedule(
      anniv({ accrualAmountPerCycle: 2, accrueAt: 'START' }),
      CAL2026,
      '2025-02-12',
    );
    expect(s.every((c) => c.days === 2)).toBe(true);
    expect(
      annualEntitlement(
        anniv({ accrualAmountPerCycle: 2 }),
        CAL2026,
        '2025-02-12',
      ),
    ).toBe(8);
  });

  it('due credits skip what is recorded and what is not yet due', () => {
    const r = anniv({ accrueAt: 'START' });
    const due = dueCredits(
      r,
      CAL2026,
      '2025-02-12',
      '2026-06-01',
      new Set(['2026-02-12']),
    );
    expect(due.map((c) => c.dueOn)).toEqual(['2026-05-12']);
    expect(nextCredit(r, CAL2026, '2025-02-12', '2026-06-01')?.dueOn).toBe(
      '2026-08-12',
    );
  });

  it('works in an April-March leave year', () => {
    const s = accrualSchedule(
      anniv({ accrueAt: 'START' }),
      y2027,
      '2025-02-12',
    );
    expect(s.map((c) => c.dueOn)).toEqual([
      '2027-05-12',
      '2027-08-12',
      '2027-11-12',
      '2028-02-12',
    ]);
  });
});

describe('planAccrual - leave type edited after it accrued', () => {
  const r = (over: Partial<AccrualRule> = {}) =>
    rule({
      basis: 'JOINING_ANNIVERSARY',
      accrualFrequency: AccrualFrequency.QUARTERLY,
      annualQuota: 6,
      accrueAt: 'START',
      ...over,
    });
  // Joined 1 Apr 2026; today 11 Oct 2026: starts 1 Apr, 1 Jul, 1 Oct are due.
  const today = '2026-10-11';
  const join = '2026-04-01';

  it('quota halved after two credits of 3: old credits are re-priced and the new one is not stacked on top', () => {
    const entries = [
      { id: 'a', periodStart: '2026-04-01', days: 3 },
      { id: 'b', periodStart: '2026-07-01', days: 3 },
    ];
    const plan = planAccrual(
      r(),
      CAL2026,
      join,
      today,
      entries,
      { closing: 6, pending: 0 },
      null,
    );
    expect(plan.fixes.map((f) => [f.periodStart, f.from, f.to])).toEqual([
      ['2026-04-01', 3, 1.5],
      ['2026-07-01', 3, 1.5],
    ]);
    expect(plan.credits.map((c) => [c.due.period.start, c.days])).toEqual([
      ['2026-10-01', 1.5],
    ]);
    // 6 - 1.5 - 1.5 + 1.5 = 4.5
  });

  it('a reduction never takes the balance below what is used or pending', () => {
    const entries = [{ id: 'a', periodStart: '2026-04-01', days: 3 }];
    const plan = planAccrual(
      r({ annualQuota: 0, accrualAmountPerCycle: 0.5 }),
      CAL2026,
      join,
      today,
      entries,
      { closing: 1, pending: 0.5 },
      null,
    );
    // wants 3 -> 0.5 (reduce 2.5) but only 0.5 of the balance is free
    expect(plan.fixes[0]).toMatchObject({ from: 3, to: 2.5 });
  });

  it('start -> end timing withdraws the credit of the period still running', () => {
    const entries = [{ id: 'c', periodStart: '2026-10-01', days: 1.5 }];
    const plan = planAccrual(
      r({ accrueAt: 'END' }),
      CAL2026,
      join,
      today,
      entries,
      { closing: 1.5, pending: 0 },
      null,
    );
    expect(plan.fixes).toEqual([
      { id: 'c', periodStart: '2026-10-01', from: 1.5, to: 0 },
    ]);
  });

  it('nothing to do when the ledger already matches', () => {
    const entries = [
      { id: 'a', periodStart: '2026-04-01', days: 1.5 },
      { id: 'b', periodStart: '2026-07-01', days: 1.5 },
      { id: 'c', periodStart: '2026-10-01', days: 1.5 },
    ];
    const plan = planAccrual(
      r(),
      CAL2026,
      join,
      today,
      entries,
      { closing: 4.5, pending: 0 },
      null,
    );
    expect(plan).toEqual({ fixes: [], credits: [] });
  });
});

describe('accrualSchedule in the longer year of a leave-year change', () => {
  const total = (c: { days: number }[]) => Math.round(c.reduce((n, x) => n + x.days, 0) * 100) / 100;
  const starts = (c: { period: { start: string } }[]) => c.map((x) => x.period.start);

  it('counts from the leave year that is set (1 Apr 2026 - 31 Mar 2027) and adds up to the yearly quota', () => {
    // January 2026 - March 2027 is the transition year; it is credited as April 2026 - March 2027: 12 credits, 18 days.
    const monthly = accrualSchedule(rule(), ext2026, '2020-01-01');
    expect(monthly).toHaveLength(12);
    expect(monthly[0].period.start).toBe('2026-04-01');
    expect(total(monthly)).toBe(18);
    const quarterly = accrualSchedule(rule({ annualQuota: 6, accrualFrequency: AccrualFrequency.QUARTERLY }), ext2026, '2020-01-01');
    expect(starts(quarterly)).toEqual(['2026-04-01', '2026-07-01', '2026-10-01', '2027-01-01']);
    expect(total(quarterly)).toBe(6);
  });

  it('lines two-monthly and half-yearly cycles up with April, not January', () => {
    expect(starts(accrualSchedule(rule({ accrualFrequency: AccrualFrequency.BI_MONTHLY }), ext2026, '2020-01-01'))).toEqual([
      '2026-04-01', '2026-06-01', '2026-08-01', '2026-10-01', '2026-12-01', '2027-02-01',
    ]);
    expect(starts(accrualSchedule(rule({ accrualFrequency: AccrualFrequency.HALF_YEARLY }), ext2026, '2020-01-01'))).toEqual(['2026-04-01', '2026-10-01']);
  });

  it('keeps a 12-month year, and an explicit days-per-credit, as set', () => {
    expect(total(accrualSchedule(rule(), y2027, '2020-01-01'))).toBe(18);
    expect(total(accrualSchedule(rule({ accrualAmountPerCycle: 2 }), ext2026, '2020-01-01'))).toBe(24);
  });
});
