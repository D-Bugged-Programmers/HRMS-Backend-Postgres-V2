import { currentLeaveYear, leaveYearBounds, leaveYearLabel } from './leave-year';

// The leave year Ask HR now takes from the official balance calculation: an April-March company (anchored at 2026).
const apr = { startMonth: 4, anchorYear: 2026 };
describe('April-March leave year boundaries', () => {
  it.each([
    ['2027-01-15', 2026], ['2027-02-20', 2026], ['2027-03-15', 2026], ['2027-03-31', 2026],
    ['2027-04-01', 2027], ['2028-01-15', 2027], ['2027-12-31', 2027],
  ])('%s belongs to the leave year starting %i', (day, year) => {
    expect(currentLeaveYear(day, apr)).toBe(year);
  });
  it('names the range and label', () => {
    expect(leaveYearBounds(2026, apr)).toMatchObject({ start: '2026-04-01', end: '2027-03-31', months: 12 });
    expect(leaveYearLabel(2027, apr)).toBe('2027-28');
  });
  it('a January-December company and a July start behave on their own settings', () => {
    expect(currentLeaveYear('2027-03-15', { startMonth: 1, anchorYear: null })).toBe(2027);
    expect(currentLeaveYear('2027-03-15', { startMonth: 7, anchorYear: 2026 })).toBe(2026);
    expect(currentLeaveYear('2027-07-01', { startMonth: 7, anchorYear: 2026 })).toBe(2027);
  });
});
