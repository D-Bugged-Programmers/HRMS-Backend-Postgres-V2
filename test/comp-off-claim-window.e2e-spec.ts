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
// 20:30 UTC on 29 Nov 2026 = 02:00 IST on 30 Nov 2026: "today" for the company is 30-11-2026 (UTC's date is still 29th).
const NOW = new Date('2026-11-29T20:30:00Z');
const KEEP = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;

describe('Comp-off claim window (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string; let token: string; let adminToken: string; let empId: string; let pw: string;
  const api = () => request(app.getHttpServer());
  const at = async <T>(fn: () => Promise<T>) => {
    jest.useFakeTimers({ now: NOW, doNotFake: [...KEEP] });
    try {
      token = (await api().post('/auth/login').send({ email: 'co-emp@example.test', password: pw })).body.accessToken;
      adminToken = (await api().post('/auth/login').send({ email: 'co-admin@example.test', password: PASSWORD })).body.accessToken;
      return await fn();
    } finally { jest.useRealTimers(); }
  };
  const settings = (within: number | null, expiry: number) => prisma.payrollSettings.updateMany({ where: { organizationId: org }, data: { compOffClaimWithinDays: within, compOffExpiryDays: expiry } });
  const claim = (date: string) => api().post('/comp-offs').set({ Authorization: `Bearer ${token}` }).send({ earnedForDate: date, reason: 'worked' });
  const wipe = () => prisma.compOff.deleteMany({ where: { organizationId: org } });

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Co Org', name: 'Founder', email: 'co-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'co-admin@example.test' } }); org = f.organizationId;
    const a = (await api().post('/auth/login').send({ email: 'co-admin@example.test', password: PASSWORD })).body.accessToken;
    const r = await api().post('/employees').set({ Authorization: `Bearer ${a}` }).send({ name: 'Co Person', email: 'co-emp@example.test', joiningDate: '2025-01-01' });
    expect(r.status).toBe(201); empId = r.body.employee.id; pw = r.body.generatedPassword;
    await api().get('/payroll-settings').set({ Authorization: `Bearer ${a}` }); // makes sure the settings row exists
    // Comp-off is only for work on a weekly off or a holiday: the dates used below are company holidays.
    const days = ['2026-11-25', '2026-11-10', '2026-10-31', '2026-10-30', '2026-10-20', '2026-09-01', '2026-08-31', '2026-01-05', '2026-11-23', '2026-11-22', '2026-11-20', '2026-12-01'];
    await prisma.holiday.createMany({ data: days.map((date, i) => ({ organizationId: org, name: `Test day ${i}`, date, year: 2026, departmentId: null, type: 'COMPANY', isOptional: false, isActive: true })) as never });
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  it('with a 30-day window: inside and on the boundary day is allowed; one day beyond, months back and future are refused', async () => {
    await settings(30, 90);
    await at(async () => {
      for (const d of ['2026-11-25', '2026-11-10', '2026-10-31']) { const r = await claim(d); expect({ d, s: r.status, m: r.status === 201 ? '' : r.body.message }).toEqual({ d, s: 201, m: '' }); }
      for (const d of ['2026-10-30', '2026-10-20', '2026-09-01']) {
        const r = await claim(d);
        expect({ d, s: r.status }).toEqual({ d, s: 400 });
        expect(r.body.message).toMatch(/within 30 days/);
      }
      const future = await claim('2026-12-01');
      expect(future.status).toBe(400);
      expect(await prisma.compOff.count({ where: { organizationId: org, employeeId: empId } })).toBe(3);
    });
  });
  it('the preview and the bulk claim apply the same window; a mixed bulk claim keeps the valid dates and says why the rest failed', async () => {
    await wipe();
    await at(async () => {
      const pv = (await api().get('/comp-offs/preview').query({ dates: '2026-11-20,2026-10-20' }).set({ Authorization: `Bearer ${token}` }).expect(200)).body.dates;
      expect(pv.map((x: { ok: boolean }) => x.ok)).toEqual([false, true]);
      expect(pv.find((x: { date: string }) => x.date === '2026-10-20').error).toMatch(/within 30 days/);
      const bulk = await api().post('/comp-offs/bulk').set({ Authorization: `Bearer ${token}` }).send({ dates: ['2026-11-20', '2026-10-20'], reason: 'worked' }).expect(201);
      expect(bulk.body.created).toHaveLength(1);
      expect(bulk.body.failed).toEqual([{ date: '2026-10-20', message: expect.stringMatching(/within 30 days/) }]);
    });
  });
  it('the balance tells the app the window (earliest claimable day, from the company day, not UTC)', async () => {
    await at(async () => {
      const b = (await api().get('/comp-offs/balance').set({ Authorization: `Bearer ${token}` }).expect(200)).body;
      expect(b.claimWindow).toEqual({ today: '2026-11-30', withinDays: 30, expiryDays: 90, earliestDate: '2026-10-31' });
    });
  });
  it('no window of its own: a claim is still refused if its credit would already be expired, and allowed up to the last valid day', async () => {
    await settings(null, 90); await wipe();
    await at(async () => {
      const ok = await claim('2026-09-01');            // exactly 90 days back: expires today, still valid today
      expect(ok.status).toBe(201);
      expect(ok.body.expiryDate).toBe('2026-11-30');
      const old = await claim('2026-08-31');           // 91 days back: would be created already expired
      expect(old.status).toBe(400);
      expect(old.body.message).toMatch(/expires 90 days after/);
      expect((await api().get('/comp-offs/balance').set({ Authorization: `Bearer ${token}` })).body.claimWindow).toMatchObject({ withinDays: null, earliestDate: '2026-09-01' });
    });
  });
  it('a company whose comp-off never expires and has no window keeps allowing any past day', async () => {
    await settings(null, 0); await wipe();
    await at(async () => {
      const r = await claim('2026-01-05');
      expect({ s: r.status, expiry: r.body.expiryDate }).toEqual({ s: 201, expiry: null });
      expect((await api().get('/comp-offs/balance').set({ Authorization: `Bearer ${token}` })).body.claimWindow.earliestDate).toBeNull();
    });
  });
  it('different companies keep different windows, and an approved claim still works as before', async () => {
    await settings(7, 90); await wipe();
    await at(async () => {
      expect((await claim('2026-11-23')).status).toBe(201);   // 7 days back
      expect((await claim('2026-11-22')).status).toBe(400);   // 8 days back
      const id = (await prisma.compOff.findFirstOrThrow({ where: { organizationId: org, employeeId: empId } })).id;
      const rev = await api().patch(`/comp-offs/${id}/review`).set({ Authorization: `Bearer ${adminToken}` }).send({ decision: 'APPROVED' });
      expect(rev.status).toBe(200);
      expect(rev.body.status).toBe('APPROVED');
    });
  });
  it('the setting itself is validated, and can be cleared', async () => {
    await at(async () => {
      const put = (body: object) => api().put('/payroll-settings').set({ Authorization: `Bearer ${adminToken}` }).send(body);
      expect((await put({ compOffClaimWithinDays: 0 })).status).toBe(400);
      expect((await put({ compOffClaimWithinDays: 400 })).status).toBe(400);
      const set = await put({ compOffClaimWithinDays: 45 });
      expect({ s: set.status, v: set.body.compOffClaimWithinDays }).toEqual({ s: 200, v: 45 });
      const cleared = await put({ compOffClaimWithinDays: null });
      expect({ s: cleared.status, v: cleared.body.compOffClaimWithinDays }).toEqual({ s: 200, v: null });
    });
  });
});
