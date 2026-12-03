import { appliedIn, suggestionMonths } from './opening-balance-suggestion';

describe('suggestionMonths', () => {
  it('covers April to October for a November go-live', () => {
    const m = suggestionMonths(2026, 4, 7, null);
    expect(m.map((x) => x.month)).toEqual([4, 5, 6, 7, 8, 9, 10]);
  });

  it('starts at the joining month and takes part of it', () => {
    const m = suggestionMonths(2026, 4, 7, '2026-10-02');
    expect(m).toHaveLength(1);
    expect(m[0].share).toBeCloseTo(30 / 31);
  });

  it('rolls into the next calendar year', () => {
    expect(suggestionMonths(2026, 4, 11, null).at(-1)).toMatchObject({ month: 2, year: 2027 });
  });
});

describe('appliedIn', () => {
  const june = { start: '2026-06-01', end: '2026-06-30' };
  it('follows the configuration revision dates', () => {
    expect(appliedIn([], june)).toBe(true);
    expect(appliedIn([{ effectiveFrom: '2026-07-01', effectiveTo: null, isEnabled: true }], june)).toBe(false);
    expect(appliedIn([{ effectiveFrom: '2026-04-01', effectiveTo: null, isEnabled: true }], june)).toBe(true);
    expect(appliedIn([{ effectiveFrom: '2026-04-01', effectiveTo: null, isEnabled: false }], june)).toBe(false);
  });
});
