import { BadRequestException } from '@nestjs/common';
import { AttendanceService } from './attendance.service';
import { todayInOrgTz } from '../common/org-date';

// Work From Home for today after the person has punched out ("done for the day"): refused. Another day is still allowed.
const TODAY = todayInOrgTz('Asia/Kolkata');
const day = (n: number) => todayInOrgTz('Asia/Kolkata', new Date(Date.now() + n * 86_400_000));
const TOMORROW = day(1);
const IN_THREE_DAYS = day(3);
function build(doneToday: boolean) {
  const svc = Object.create(AttendanceService.prototype) as any;
  const seen: any = { range: false, lookup: null };
  svc.prisma = { organization: { findUnique: async () => ({ enableWFH: true }) } };
  svc.getOrgTimezone = async () => 'Asia/Kolkata';
  svc.requestWfhRange = async () => { seen.range = true; return { count: 2 }; };
  svc.scopedPrisma = {
    attendance: { findFirst: async (a: any) => { seen.lookup = a; return doneToday && a.where.outTime ? { id: 'a1' } : null; } },
    user: { findFirst: async () => { throw new Error('reached the later checks'); } },
  };
  return { svc: svc as { setWorkArrangement: (d: any, a: any, o: string) => Promise<unknown> }, seen };
}
const me = { id: 'e1', role: 'EMPLOYEE' } as any;
const dto = (extra: object = {}) => ({ workArrangement: 'WFH', reason: 'x', ...extra });

describe('Work From Home after punching out', () => {
  it.each([
    ['no date (the Today toggle)', dto()],
    ['today by date', dto({ date: TODAY })],
    ['a range that starts today', dto({ date: TODAY, endDate: IN_THREE_DAYS })],
  ])('is refused for %s', async (_n, body) => {
    const { svc, seen } = build(true);
    await expect(svc.setWorkArrangement(body, me, 'o')).rejects.toBeInstanceOf(BadRequestException);
    expect(seen.range).toBe(false);
  });
  it('asks only whether this person punched out today', async () => {
    const { svc, seen } = build(true);
    await svc.setWorkArrangement(dto(), me, 'o').catch(() => {});
    expect(seen.lookup.where).toMatchObject({ organizationId: 'o', employeeId: 'e1', date: TODAY, outTime: { not: null } });
  });
  it('is not refused while they are still working today (it carries on to the later checks)', async () => {
    const { svc } = build(false);
    await expect(svc.setWorkArrangement(dto(), me, 'o')).rejects.toThrow('reached the later checks');
  });
  it('is not refused for another day, even when today is done', async () => {
    const { svc } = build(true);
    await expect(svc.setWorkArrangement(dto({ date: TOMORROW }), me, 'o')).rejects.toThrow('reached the later checks');
    const range = build(true);
    expect(await range.svc.setWorkArrangement(dto({ date: TOMORROW, endDate: IN_THREE_DAYS }), me, 'o')).toEqual({ count: 2 });
  });
  it('going back to the office is never refused by this rule', async () => {
    const { svc } = build(true);
    await expect(svc.setWorkArrangement({ workArrangement: 'OFFICE' }, me, 'o')).rejects.toThrow('reached the later checks');
  });
});
