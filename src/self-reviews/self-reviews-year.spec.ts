import { SelfReviewsService } from './self-reviews.service';

const service = (startMonth: number | null, timezone: string) => new SelfReviewsService({
  payrollSettings: { findFirst: async () => (startMonth === null ? null : { financialYearStartMonth: startMonth }) },
  organization: { findFirst: async () => ({ timezone }) },
} as never, {} as never, {} as never);

describe('the financial year of the self-review', () => {
  afterEach(() => jest.useRealTimers());
  const at = (iso: string) => jest.useFakeTimers().setSystemTime(new Date(iso));

  it.each([
    // 31 March, 23:59 in India.
    ['2027-03-31T18:29:00Z', 'Asia/Kolkata', '2026-27'],
    // 1 April, 00:01 in India: still 31 March in UTC.
    ['2027-03-31T18:31:00Z', 'Asia/Kolkata', '2027-28'],
    ['2027-04-01T00:30:00Z', 'Asia/Kolkata', '2027-28'],
    ['2027-03-31T23:30:00Z', 'UTC', '2026-27'],
  ])('at %s in %s it is %s', async (iso, zone, year) => {
    at(iso);
    await expect(service(4, zone).currentFinancialYear('org')).resolves.toBe(year);
  });

  it('follows the company’s own start month, April when none is set', async () => {
    at('2027-02-10T10:00:00Z');
    await expect(service(1, 'Asia/Kolkata').currentFinancialYear('org')).resolves.toBe('2027-28');
    await expect(service(null, 'Asia/Kolkata').currentFinancialYear('org')).resolves.toBe('2026-27');
  });
});
