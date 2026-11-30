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
const KEEP_REAL = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;

describe('Ask HR leave balance follows the company leave year (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string; let token: string; let empId: string; let empPassword: string;
  const api = () => request(app.getHttpServer());
  const at = async <T>(iso: string, fn: () => Promise<T>) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: [...KEEP_REAL] }); try { return await fn(); } finally { jest.useRealTimers(); } };
  const both = (iso: string) => at(iso, async () => {
    // Signed in at the faked moment, so the access token is valid then.
    token = (await api().post('/auth/login').send({ email: 'ly-emp@example.test', password: empPassword })).body.accessToken;
    const ask = (await api().get('/ask-hr').query({ q: 'How many leaves do I have left?' }).set({ Authorization: `Bearer ${token}` }).expect(200)).body.cards.find((c: { kind: string }) => c.kind === 'balance');
    const official = (await api().get('/leaves/balance').set({ Authorization: `Bearer ${token}` }).expect(200)).body;
    return { ask, official };
  });

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Ly Org', name: 'Founder', email: 'ly-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'ly-admin@example.test' } }); org = f.organizationId;
    const adminTok = (await api().post('/auth/login').send({ email: 'ly-admin@example.test', password: PASSWORD })).body.accessToken;
    const r = await api().post('/employees').set({ Authorization: `Bearer ${adminTok}` }).send({ name: 'Ly Person', email: 'ly-emp@example.test', joiningDate: '2024-01-01' });
    expect(r.status).toBe(201); empId = r.body.employee.id; empPassword = r.body.generatedPassword;
    token = (await api().post('/auth/login').send({ email: 'ly-emp@example.test', password: r.body.generatedPassword })).body.accessToken;
    // An April-March leave year starting in 2026.
    await prisma.organization.update({ where: { id: org }, data: { leaveYearStartMonth: 4, leaveYearAnchorYear: 2026 } });
    const types = await prisma.leaveType.findMany({ where: { organizationId: org, isActive: true } });
    const t = types.find((x) => x.code === 'CL')!;
    await prisma.leaveType.update({ where: { id: t.id }, data: { allocationType: 'FIXED_ANNUAL', annualQuota: 12 } });
    await prisma.leaveBalance.deleteMany({ where: { organizationId: org } });
    // The two leave years carry clearly different balances, so a wrong year would show.
    for (const [year, credited, availed] of [[2026, 12, 5], [2027, 20, 1]] as const) {
      await prisma.leaveBalance.create({ data: { organizationId: org, employeeId: empId, leaveTypeId: t.id, year, opening: 0, credited, availed, closing: credited - availed } });
    }
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  it.each([
    ['15 Jan 2027 (before April)', '2027-01-15T06:00:00Z', 2026, 7],
    ['20 Feb 2027', '2027-02-20T06:00:00Z', 2026, 7],
    ['15 Mar 2027', '2027-03-15T06:00:00Z', 2026, 7],
    ['31 Mar 2027 (last day)', '2027-03-31T06:00:00Z', 2026, 7],
    ['1 Apr 2027 (new leave year)', '2027-04-01T06:00:00Z', 2027, 19],
    ['15 Jan 2028', '2028-01-15T06:00:00Z', 2027, 19],
  ])('%s uses the leave year starting %i and matches the official balance', async (_label, iso, year, available) => {
    const { ask, official } = await both(iso);
    expect(ask.year).toBe(year);
    expect(official.leaveYear.year).toBe(year);
    expect(ask.start).toBe(`${year}-04-01`);
    expect(ask.end).toBe(`${year + 1}-03-31`);
    expect(ask.label).toBe(`${year}-${String(year + 1).slice(2)}`);
    const cl = ask.items.find((i: { leaveType: string }) => /casual/i.test(i.leaveType));
    expect(cl.available).toBe(available);
    const off = official.balances.find((b: { leaveType: { code: string } }) => b.leaveType.code === 'CL');
    expect({ available: cl.available, used: cl.used, pending: cl.pending }).toEqual({ available: off.available, used: off.availed, pending: off.pending });
  });
  it('a January-December company is unchanged', async () => {
    await prisma.organization.update({ where: { id: org }, data: { leaveYearStartMonth: 1, leaveYearAnchorYear: null } });
    const { ask, official } = await both('2027-02-20T06:00:00Z');
    expect(ask.year).toBe(2027);
    expect(ask.label).toBe('2027');
    expect(official.leaveYear.year).toBe(2027);
  });
});
