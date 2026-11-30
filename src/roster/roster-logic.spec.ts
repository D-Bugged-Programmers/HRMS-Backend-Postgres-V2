import { BadRequestException } from '@nestjs/common';
import { assertNoRepeats, assertRange, daysBetween, entryData, isCalendarDate, MAX_RANGE_DAYS, rosterState } from './roster-logic';

describe('dates and ranges', () => {
  it('accepts real calendar dates only', () => {
    expect(['2027-02-28', '2028-02-29', '2027-12-31'].every(isCalendarDate)).toBe(true);
    expect(['2027-02-29', '2027-13-01', '2027-1-1', '', 'tomorrow', null, 20270101].some(isCalendarDate)).toBe(false);
  });
  it('counts days across month and year ends', () => {
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
    expect(daysBetween('2027-02-27', '2027-03-01')).toBe(2);
  });
  it('allows a day, a week, a month, up to the limit; refuses more, backwards and invalid ranges', () => {
    expect(() => assertRange('2027-01-04', '2027-01-04')).not.toThrow();
    expect(() => assertRange('2027-01-04', '2027-01-10')).not.toThrow();
    expect(() => assertRange('2027-01-01', '2027-01-31')).not.toThrow();
    expect(() => assertRange('2027-01-01', '2027-03-03')).not.toThrow(); // exactly 62 days
    expect(() => assertRange('2027-01-01', '2027-03-04')).toThrow(`at most ${MAX_RANGE_DAYS} days`);
    expect(() => assertRange('2027-01-10', '2027-01-04')).toThrow('before the start');
    expect(() => assertRange('2027-02-30', '2027-03-04')).toThrow('valid start and end');
  });
});

describe('entryData', () => {
  const base = { employeeId: 'e1', date: '2027-01-04' };
  it('stores a shift with trimmed text and a default break of 0', () => {
    expect(entryData({ ...base, kind: 'SHIFT', label: ' Morning ', startTime: '09:00', endTime: '18:00', note: '  ' })).toEqual({
      kind: 'SHIFT', label: 'Morning', startTime: '09:00', endTime: '18:00', breakMinutes: 0, note: null,
    });
  });
  it('accepts an overnight shift and a break shorter than it', () => {
    expect(entryData({ ...base, kind: 'SHIFT', startTime: '22:00', endTime: '06:00', breakMinutes: 30 })).toMatchObject({ startTime: '22:00', endTime: '06:00', breakMinutes: 30 });
  });
  it('a day off keeps no times or break, even when some are sent', () => {
    expect(entryData({ ...base, kind: 'DAY_OFF', label: 'Rostered off', startTime: '09:00', endTime: '18:00', breakMinutes: 30 })).toEqual({
      kind: 'DAY_OFF', label: 'Rostered off', startTime: null, endTime: null, breakMinutes: null, note: null,
    });
  });
  it.each([
    ['no times', { kind: 'SHIFT' as const }],
    ['only a start', { kind: 'SHIFT' as const, startTime: '09:00' }],
    ['a bad time', { kind: 'SHIFT' as const, startTime: '9:00', endTime: '18:00' }],
    ['hour 24', { kind: 'SHIFT' as const, startTime: '09:00', endTime: '24:00' }],
    ['the same start and end', { kind: 'SHIFT' as const, startTime: '09:00', endTime: '09:00' }],
    ['a break as long as the shift', { kind: 'SHIFT' as const, startTime: '09:00', endTime: '10:00', breakMinutes: 60 }],
    ['a negative break', { kind: 'SHIFT' as const, startTime: '09:00', endTime: '18:00', breakMinutes: -5 }],
    ['a fractional break', { kind: 'SHIFT' as const, startTime: '09:00', endTime: '18:00', breakMinutes: 2.5 }],
  ])('refuses %s', (_name, extra) => {
    expect(() => entryData({ ...base, ...extra })).toThrow(BadRequestException);
  });
  it('refuses an invalid date', () => {
    expect(() => entryData({ employeeId: 'e1', date: '2027-02-30', kind: 'DAY_OFF' })).toThrow('not a valid date');
  });
});

describe('assertNoRepeats and rosterState', () => {
  it('refuses the same person and day twice, allows the same day for others', () => {
    expect(() => assertNoRepeats([{ employeeId: 'a', date: '2027-01-04' }, { employeeId: 'b', date: '2027-01-04' }])).not.toThrow();
    expect(() => assertNoRepeats([{ employeeId: 'a', date: '2027-01-04' }, { employeeId: 'a', date: '2027-01-04' }])).toThrow('twice');
  });
  it('tells published, not yet published and nothing apart', () => {
    expect(rosterState(3, 0)).toBe('PUBLISHED');
    expect(rosterState(3, 2)).toBe('PUBLISHED');
    expect(rosterState(0, 2)).toBe('NOT_PUBLISHED');
    expect(rosterState(0, 0)).toBe('NONE');
  });
});
