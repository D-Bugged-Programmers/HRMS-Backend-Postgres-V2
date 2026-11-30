import { chosenIssueDayInstant, letterIssueDay, letterNumberDate } from './letter-date';
import { formatDateDisplay } from '../payroll/format-date';

describe('letterIssueDay', () => {
  it.each([
    // 31 Dec 20:00 UTC: already 1 Jan in India, still 31 Dec in London and New York.
    ['2026-12-31T20:00:00.000Z', 'Asia/Kolkata', '2027-01-01'],
    ['2026-12-31T20:00:00.000Z', 'America/New_York', '2026-12-31'],
    ['2026-12-31T20:00:00.000Z', 'Europe/London', '2026-12-31'],
    // India, either side of its midnight.
    ['2026-11-30T18:29:59.999Z', 'Asia/Kolkata', '2026-11-30'],
    ['2026-11-30T18:30:00.000Z', 'Asia/Kolkata', '2026-12-01'],
    // New York in winter (UTC-5): the UTC date is a day ahead before local midnight.
    ['2026-12-01T04:59:00.000Z', 'America/New_York', '2026-11-30'],
    ['2026-12-01T05:01:00.000Z', 'America/New_York', '2026-12-01'],
    // New York in summer (UTC-4).
    ['2027-07-01T03:59:00.000Z', 'America/New_York', '2027-06-30'],
    ['2027-07-01T04:01:00.000Z', 'America/New_York', '2027-07-01'],
    // The nights the clocks change in New York (14 Mar and 7 Nov 2027).
    ['2027-03-14T04:59:00.000Z', 'America/New_York', '2027-03-13'],
    ['2027-03-15T03:59:00.000Z', 'America/New_York', '2027-03-14'],
    ['2027-03-15T04:01:00.000Z', 'America/New_York', '2027-03-15'],
    ['2027-11-07T03:59:00.000Z', 'America/New_York', '2027-11-06'],
    ['2027-11-08T04:59:00.000Z', 'America/New_York', '2027-11-07'],
    ['2027-11-08T05:01:00.000Z', 'America/New_York', '2027-11-08'],
    // London: GMT in winter, BST in summer, and the change nights (28 Mar and 31 Oct 2027).
    ['2027-01-15T23:59:00.000Z', 'Europe/London', '2027-01-15'],
    ['2027-07-15T22:59:00.000Z', 'Europe/London', '2027-07-15'],
    ['2027-07-15T23:01:00.000Z', 'Europe/London', '2027-07-16'],
    ['2027-03-28T23:01:00.000Z', 'Europe/London', '2027-03-29'],
    ['2027-10-31T23:01:00.000Z', 'Europe/London', '2027-10-31'],
    // A real moment that is exactly midnight UTC is still read in the zone.
    ['2026-12-01T00:00:00.000Z', 'America/New_York', '2026-11-30'],
  ])('%s in %s is %s', (instant, zone, day) => {
    expect(letterIssueDay(new Date(instant), zone)).toBe(day);
  });

  it.each(['Asia/Kolkata', 'America/New_York', 'Europe/London', 'Pacific/Auckland', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'])(
    'a day HR chose is that day in %s',
    (zone) => {
      for (const day of ['2027-01-01', '2027-07-31', '2027-12-31']) {
        expect(letterIssueDay(chosenIssueDayInstant(day), zone)).toBe(day);
      }
    },
  );

  it.each([null, undefined, '', 'Not/AZone'])('takes the product default for the zone %p', (zone) => {
    expect(letterIssueDay(new Date('2026-12-31T20:00:00.000Z'), zone)).toBe('2027-01-01');
  });

  it('does not change the saved moment', () => {
    const at = new Date('2026-12-31T20:00:00.123Z');
    letterIssueDay(at, 'America/New_York');
    expect(at.toISOString()).toBe('2026-12-31T20:00:00.123Z');
  });

  it('prints as that day, and fills the reference number with it', () => {
    expect(formatDateDisplay('2026-12-31')).toBe('31-12-2026');
    const d = letterNumberDate('2026-12-31');
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2026, 12, 31]);
  });
});
