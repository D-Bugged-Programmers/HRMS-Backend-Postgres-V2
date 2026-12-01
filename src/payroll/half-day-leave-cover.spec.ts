import { planHalfDayCover } from './half-day-leave-cover';

describe('planHalfDayCover', () => {
  const yearOf = () => 2026;
  const cl = { id: 'cl', name: 'Casual Leave', availableByYear: new Map([[2026, 1]]) };
  const pl = { id: 'pl', name: 'Privilege Leave', availableByYear: new Map([[2026, 0.5]]) };

  it('uses the listed types in order until their free days run out, then leaves the rest unpaid', () => {
    const out = planHalfDayCover(['2026-12-09', '2026-12-02', '2026-12-05', '2026-12-12'], [cl, pl], yearOf);
    expect(out.map((c) => [c.date, c.leaveTypeId])).toEqual([
      ['2026-12-02', 'cl'],
      ['2026-12-05', 'cl'],
      ['2026-12-09', 'pl'],
    ]);
  });

  it('skips a type with less than half a day free and does not change the caller balances', () => {
    const low = { id: 'el', name: 'Earned Leave', availableByYear: new Map([[2026, 0.25]]) };
    expect(planHalfDayCover(['2026-12-02'], [low, pl], yearOf).map((c) => c.leaveTypeId)).toEqual(['pl']);
    expect(pl.availableByYear.get(2026)).toBe(0.5);
  });

  it('covers nothing when no type has balance', () => {
    expect(planHalfDayCover(['2026-12-02'], [], yearOf)).toEqual([]);
  });
});
