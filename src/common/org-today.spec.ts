import { orgToday } from './org-today';

const prismaFor = (timezone: string | null) => ({ organization: { findFirst: async () => (timezone === null ? null : { timezone }) } });
// 2026-11-29 20:30 UTC = 2026-11-30 02:00 in India (UTC+5:30), 2026-11-29 in New York (UTC-5)
const at = (iso: string) => new Date(iso);

describe('orgToday', () => {
  it('uses the organisation time zone, not UTC', async () => {
    expect(await orgToday(prismaFor('Asia/Kolkata'), 'o', at('2026-11-29T20:30:00Z'))).toBe('2026-11-30');
    expect(at('2026-11-29T20:30:00Z').toISOString().slice(0, 10)).toBe('2026-11-29');
  });
  it('IST boundaries around UTC midnight (05:30 IST)', async () => {
    const ist = prismaFor('Asia/Kolkata');
    expect(await orgToday(ist, 'o', at('2026-11-29T18:31:00Z'))).toBe('2026-11-30'); // 00:01 IST
    expect(await orgToday(ist, 'o', at('2026-11-29T23:59:00Z'))).toBe('2026-11-30'); // 05:29 IST
    expect(await orgToday(ist, 'o', at('2026-11-30T00:01:00Z'))).toBe('2026-11-30'); // 05:31 IST
    expect(await orgToday(ist, 'o', at('2026-11-29T18:29:00Z'))).toBe('2026-11-29'); // 23:59 the day before
    expect(await orgToday(ist, 'o', at('2026-11-30T08:30:00Z'))).toBe('2026-11-30'); // afternoon
  });
  it('another zone, and the default when none is set', async () => {
    expect(await orgToday(prismaFor('America/New_York'), 'o', at('2026-11-30T03:00:00Z'))).toBe('2026-11-29');
    expect(await orgToday(prismaFor('Pacific/Auckland'), 'o', at('2026-11-29T12:30:00Z'))).toBe('2026-11-30');
    expect(await orgToday(prismaFor(null), 'o', at('2026-11-29T20:30:00Z'))).toBe('2026-11-30');
  });
});
