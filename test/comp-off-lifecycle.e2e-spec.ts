import * as path from 'path';
import * as dotenv from 'dotenv';
dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { createValidationPipe } from '../src/common/validation-pipe';

const PASSWORD = 'TestPass123!';
// Working days (Mon-Fri), from `from` days ahead, so each test uses its own dates.
const workday = (from: number, nth = 0) => {
  let n = 0;
  for (let i = from; i < from + 120; i += 1) {
    const d = new Date(); d.setUTCDate(d.getUTCDate() + i);
    if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) { if (n === nth) return d.toISOString().slice(0, 10); n += 1; }
  }
  throw new Error('no workday');
};
const ymd = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };

describe('Comp-off balance across its whole life (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string; let coType: string;
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (w: string) => ({ Authorization: `Bearer ${people[w].token}` });
  const credit = (days = 1, expiryOffset: number | null = 60, status: 'APPROVED' | 'PENDING' = 'APPROVED') =>
    prisma.compOff.create({ data: { organizationId: org, employeeId: people.emp.id, earnedForDate: ymd(-3 - Math.floor(Math.random() * 1000)), daysEarned: days, expiryDate: expiryOffset === null ? null : ymd(expiryOffset), status } });
  const reset = async () => { await prisma.leave.deleteMany({ where: { organizationId: org, employeeId: people.emp.id } }); await prisma.compOff.deleteMany({ where: { organizationId: org, employeeId: people.emp.id } }); await prisma.attendance.deleteMany({ where: { organizationId: org, employeeId: people.emp.id } }); };
  const apply = (start: string, extra: Record<string, unknown> = {}) => api().post('/leaves').set(as('emp')).send({ leaveType: coType, startDate: start, endDate: start, remarks: 't', ...extra });
  const review = (id: string, decision: string) => api().patch(`/leaves/${id}/review`).set(as('admin')).send({ decision, comments: 'ok' });
  const balance = async () => (await api().get('/comp-offs/balance').set(as('emp')).expect(200)).body as { available: number; pendingLeave: number };
  const ledger = () => prisma.compOff.findMany({ where: { organizationId: org, employeeId: people.emp.id }, orderBy: { expiryDate: 'asc' } });

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Life Org', name: 'Founder', email: 'lf-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'lf-admin@example.test' } }); org = f.organizationId;
    people.admin = { id: f.id, token: (await api().post('/auth/login').send({ email: 'lf-admin@example.test', password: PASSWORD })).body.accessToken };
    const r = await api().post('/employees').set(as('admin')).send({ name: 'Lf Person', email: 'lf-emp@example.test', joiningDate: '2025-01-01' });
    expect(r.status).toBe(201);
    people.emp = { id: r.body.employee.id, token: (await api().post('/auth/login').send({ email: 'lf-emp@example.test', password: r.body.generatedPassword })).body.accessToken };
    const t = await prisma.leaveType.findFirstOrThrow({ where: { organizationId: org, code: 'COMPOFF' } });
    coType = t.id;
    const rules = { minDurationDays: 0.5, maxDurationDays: null, noticePeriodDays: 0, allowBackdated: true, maxBackdateDays: 60, allowFutureDated: true, maxAdvanceDays: null, allowHalfDay: true, sandwichLeaveApplies: false, restrictPrefixSuffixHoliday: false, maxConsecutiveDays: null, minGapBetweenRequestsDays: 0 };
    await prisma.leaveType.update({ where: { id: coType }, data: { rules, documentsRequired: false } });
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  it('0 balance: a request is refused', async () => {
    await reset();
    const r = await apply(workday(5));
    expect({ s: r.status, m: String(r.body.message) }).toMatchObject({ s: 403, m: expect.stringMatching(/Insufficient comp-off balance: 0 day/) });
  });
  it('1 credit: a 1-day request is accepted; a 2-day request is refused; a second request while the first waits is refused', async () => {
    await reset(); await credit(1);
    const two = await api().post('/leaves').set(as('emp')).send({ leaveType: coType, startDate: workday(5, 0), endDate: workday(5, 1), remarks: 't' });
    expect(two.status).toBe(403);
    const ok = await apply(workday(5, 0)); expect(ok.status).toBe(201);
    const second = await apply(workday(5, 3));
    expect(second.status).toBe(403);
    expect(String(second.body.message)).toMatch(/held by your pending comp-off/);
    expect((await balance()).pendingLeave).toBe(1);
  });
  it('many requests at the same moment cannot spend the same credit', async () => {
    await reset(); await credit(1);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => apply(workday(8, i * 2))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await prisma.leave.count({ where: { organizationId: org, employeeId: people.emp.id, status: 'PENDING' } })).toBe(1);
  });
  it('reject, or cancel, a pending request: the credit is free again', async () => {
    await reset(); await credit(1);
    const a = await apply(workday(5, 0)); expect(a.status).toBe(201);
    expect((await review(a.body.id, 'REJECTED')).status).toBe(200);
    const b = await apply(workday(5, 1)); expect(b.status).toBe(201);
    expect((await api().patch(`/leaves/${b.body.id}/cancel`).set(as('emp')).send({ reason: 'changed my mind' })).status).toBe(200);
    expect((await apply(workday(5, 2))).status).toBe(201);
    expect((await ledger())[0].daysAvailed).toBe(0);
  });
  it('approve: the credit is used once, however often the call is repeated; cancelling the approved leave restores it once', async () => {
    await reset(); await credit(1);
    const a = await apply(workday(6, 0)); expect(a.status).toBe(201);
    expect((await review(a.body.id, 'APPROVED')).status).toBe(200);
    expect((await ledger())[0]).toMatchObject({ daysAvailed: 1, status: 'AVAILED' });
    const again = await review(a.body.id, 'APPROVED'); expect(again.status).toBeGreaterThanOrEqual(400);
    expect((await ledger())[0].daysAvailed).toBe(1);
    expect(await prisma.attendance.count({ where: { organizationId: org, employeeId: people.emp.id, date: workday(6, 0), status: 'ON_LEAVE' } })).toBe(1);
    expect((await api().patch(`/leaves/${a.body.id}/cancel`).set(as('admin')).send({ reason: 'plans changed' })).status).toBe(200);
    expect((await ledger())[0]).toMatchObject({ daysAvailed: 0, status: 'APPROVED' });
    expect((await api().patch(`/leaves/${a.body.id}/cancel`).set(as('admin')).send({ reason: 'again' })).status).toBeGreaterThanOrEqual(400);
    expect((await ledger())[0].daysAvailed).toBe(0);
    expect(await prisma.attendance.count({ where: { organizationId: org, employeeId: people.emp.id, date: workday(6, 0), status: 'ON_LEAVE' } })).toBe(0);
    expect((await balance()).available).toBe(1);
  });
  it('credits that are expired, or expire before the leave starts, cannot cover it', async () => {
    await reset(); await credit(1, -1);                     // expired yesterday
    expect((await apply(workday(5))).status).toBe(403);
    await reset(); await credit(1, 7);                      // valid for another week
    expect((await apply(workday(15))).status).toBe(403);    // the leave starts after it expires
    expect((await apply(workday(2))).status).toBe(201);     // starts within its validity
  });
  it('several credits with different expiry: the one expiring soonest is used first (the existing rule)', async () => {
    await reset(); await credit(1, 60); await credit(1, 20); await credit(1, null);
    const a = await apply(workday(5)); expect(a.status).toBe(201);
    expect((await review(a.body.id, 'APPROVED')).status).toBe(200);
    const rows = await ledger();
    const byExpiry = (e: string | null) => rows.find((r) => r.expiryDate === e)!;
    expect(byExpiry(ymd(20)).daysAvailed).toBe(1);
    expect(byExpiry(ymd(60)).daysAvailed).toBe(0);
    expect(rows.find((r) => r.expiryDate === null)!.daysAvailed).toBe(0);
  });
  it('half days: allowed (and use half a credit) while the type allows them, refused when it does not', async () => {
    await reset(); await credit(1);
    const half = await apply(workday(5), { isHalfDay: true, halfDaySession: 'FIRST_HALF' }); expect(half.status).toBe(201);
    expect((await review(half.body.id, 'APPROVED')).status).toBe(200);
    expect((await ledger())[0]).toMatchObject({ daysAvailed: 0.5, status: 'PARTIALLY_AVAILED' });
    const rules = (await prisma.leaveType.findUniqueOrThrow({ where: { id: coType } })).rules as Record<string, unknown>;
    await prisma.leaveType.update({ where: { id: coType }, data: { rules: { ...rules, allowHalfDay: false } as never } });
    const refused = await apply(workday(5, 2), { isHalfDay: true, halfDaySession: 'SECOND_HALF' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    await prisma.leaveType.update({ where: { id: coType }, data: { rules: rules as never } });
  });
  it('a credit still waiting for approval cannot be used', async () => {
    await reset(); await credit(1, 60, 'PENDING');
    expect((await apply(workday(5))).status).toBe(403);
  });
  it('changing the expiry setting later does not touch credits already approved', async () => {
    await reset(); const c = await credit(1, 60);
    await prisma.payrollSettings.updateMany({ where: { organizationId: org }, data: { compOffExpiryDays: 5 } });
    expect((await prisma.compOff.findUniqueOrThrow({ where: { id: c.id } })).expiryDate).toBe(ymd(60));
    await prisma.payrollSettings.updateMany({ where: { organizationId: org }, data: { compOffExpiryDays: 90 } });
  });
  it('what can be earned: a regular working day or a future day cannot', async () => {
    await reset();
    const working = await api().post('/comp-offs').set(as('emp')).send({ earnedForDate: workday(-6, 0) > ymd(0) ? ymd(-1) : workday(-6, 0), reason: 'x' });
    expect(working.status).toBe(400);
    expect(String(working.body.message)).toMatch(/regular working day|does not earn|future/i);
    expect((await api().post('/comp-offs').set(as('emp')).send({ earnedForDate: ymd(3), reason: 'x' })).status).toBe(400);
  });
  it('the comp-off leave type switched off (eligibility removed): new requests are refused, the earned credit is kept', async () => {
    await reset(); await credit(1);
    await prisma.leaveType.update({ where: { id: coType }, data: { isActive: false } });
    const r = await apply(workday(5));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.compOff.count({ where: { organizationId: org, employeeId: people.emp.id, status: 'APPROVED' } })).toBe(1);
    await prisma.leaveType.update({ where: { id: coType }, data: { isActive: true } });
  });

  describe('who may make a new claim, and what a later change leaves alone', () => {
    const holiday = async () => { const date = ymd(-2); await prisma.holiday.createMany({ data: [{ organizationId: org, name: 'Elig day', date, year: Number(date.slice(0, 4)), departmentId: null, type: 'COMPANY', isOptional: false, isActive: true }], skipDuplicates: true } as never); return date; };
    it('with the comp-off type on and the person eligible, a claim goes through', async () => {
      await reset();
      const date = await holiday();
      const r = await api().post('/comp-offs').set(as('emp')).send({ earnedForDate: date, reason: 'worked' });
      expect({ s: r.status, m: r.status === 201 ? '' : r.body.message }).toEqual({ s: 201, m: '' });
    });
    it('switched off for the company: new claims (and the preview) are refused; credits already earned are left exactly as they were', async () => {
      await reset(); const kept = await credit(1);
      const date = await holiday();
      await prisma.leaveType.update({ where: { id: coType }, data: { isActive: false } });
      const r = await api().post('/comp-offs').set(as('emp')).send({ earnedForDate: date, reason: 'worked' });
      expect(r.status).toBe(400); expect(String(r.body.message)).toMatch(/not switched on/);
      const pv = (await api().get('/comp-offs/preview').query({ dates: date }).set(as('emp')).expect(200)).body.dates[0];
      expect(pv.ok).toBe(false);
      expect(await prisma.compOff.findUniqueOrThrow({ where: { id: kept.id } })).toMatchObject({ status: 'APPROVED', daysEarned: 1, daysAvailed: 0 });
      await prisma.leaveType.update({ where: { id: coType }, data: { isActive: true } });
    });
    it('not eligible for the type (its employee-type list leaves this person out): new claims are refused, earned credits stay', async () => {
      await reset(); const kept = await credit(1);
      const date = await holiday();
      await prisma.leaveType.update({ where: { id: coType }, data: { applicableEmployeeTypes: ['SOMETHING_ELSE'] } });
      const r = await api().post('/comp-offs').set(as('emp')).send({ earnedForDate: date, reason: 'worked' });
      expect(r.status).toBe(400); expect(String(r.body.message)).toMatch(/not eligible/);
      expect((await prisma.compOff.findUniqueOrThrow({ where: { id: kept.id } })).status).toBe('APPROVED');
      await prisma.leaveType.update({ where: { id: coType }, data: { applicableEmployeeTypes: [] } });
    });
  });

  // Runs only when AUDIT_SQL names the audit query file.
  (process.env.AUDIT_SQL ? it : it.skip)('the audit query finds records that do not add up, and leaves them as they are', async () => {
    await reset();
    const mk = (data: object) => prisma.compOff.create({ data: { organizationId: org, employeeId: people.emp.id, earnedForDate: ymd(-20 - Math.floor(Math.random() * 500)), daysEarned: 1, ...data } as never });
    await mk({ status: 'APPROVED', daysAvailed: 2 });                                        // used more than earned
    await mk({ status: 'AVAILED', daysAvailed: 0.5 });                                       // fully used, days left
    await mk({ status: 'PARTIALLY_AVAILED', daysAvailed: 0 });                               // partly used, nothing used
    await mk({ status: 'APPROVED', daysAvailed: 0, expiryDate: ymd(-5) });                   // usable but expired
    await mk({ status: 'APPROVED', daysAvailed: 0, expiryDate: '2001-01-01' });              // expiry before the day worked
    await mk({ status: 'APPROVED', daysAvailed: 0.5 });                                      // fine
    const sql = require('fs').readFileSync(process.env.AUDIT_SQL as string, 'utf8') as string;
    const rows = (await prisma.$queryRawUnsafe(sql)) as { problem: string }[];
    expect(rows.map((r) => r.problem).sort()).toEqual([
      'created already expired (expiry before the day worked)', 'marked fully used but days left', 'marked partly used but nothing used or all used',
      'still usable although past its expiry date', 'still usable although past its expiry date', 'used more than earned',
    ].sort());
    expect(await prisma.compOff.count({ where: { organizationId: org, employeeId: people.emp.id } })).toBe(6);
  });
});
