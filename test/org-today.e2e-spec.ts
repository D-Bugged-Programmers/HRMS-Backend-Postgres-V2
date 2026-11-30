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
import { FieldVisitsService } from '../src/field-tracking/field-visits.service';
import { createValidationPipe } from '../src/common/validation-pipe';

const PASSWORD = 'TestPass123!';
// 20:30 UTC on 29 Nov 2026 = 02:00 IST on 30 Nov 2026 = 15:30 on 29 Nov in New York.
const INSTANT = new Date('2026-11-29T20:30:00Z');
const ALL_BUT_DATE = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;

describe('Date-only "today" follows the organisation time zone (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string; let adminToken: string;
  const api = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${adminToken}` });
  const setTz = (tz: string) => prisma.organization.update({ where: { id: org }, data: { timezone: tz } });
  const atInstant = async <T>(fn: () => Promise<T>) => { jest.useFakeTimers({ now: INSTANT, doNotFake: [...ALL_BUT_DATE] }); try { return await fn(); } finally { jest.useRealTimers(); } };

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Tz Org', name: 'Founder', email: 'tz-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'tz-admin@example.test' } }); org = f.organizationId;
    adminToken = (await api().post('/auth/login').send({ email: 'tz-admin@example.test', password: PASSWORD })).body.accessToken;
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  const ruleSetDate = async (name: string) => {
    const res = await atInstant(() => api().post('/overtime/rule-sets').set(auth()).send({ name, designations: ['Engineer'] }));
    expect({ s: res.status, m: [200, 201].includes(res.status) ? '' : res.body.message }).toEqual({ s: res.status, m: '' });
    return (await prisma.overtimeRuleSet.findFirstOrThrow({ where: { organizationId: org, name } })).effectiveFrom;
  };

  it('IST at 02:00 on 30 Nov: a rule set with no date starts on 30 Nov, not 29 Nov (overtime)', async () => {
    await setTz('Asia/Kolkata');
    expect(await ruleSetDate('IST early')).toBe('2026-11-30');
  });
  it('another time zone (New York) on the same instant is still 29 Nov', async () => {
    await setTz('America/New_York');
    expect(await ruleSetDate('NY same moment')).toBe('2026-11-29');
  });
  it('the company time zone is what counts: Auckland is already 30 Nov', async () => {
    await setTz('Pacific/Auckland');
    expect(await ruleSetDate('Auckland')).toBe('2026-11-30');
  });
  it('date of birth: "today" for the future check is the company day (profile update)', async () => {
    await setTz('Asia/Kolkata');
    const emp = await api().post('/employees').set(auth()).send({ name: 'Tz Person', email: 'tz-person@example.test', joiningDate: '2025-01-01' });
    expect(emp.status).toBe(201);
    const born30 = await atInstant(() => api().patch(`/employees/${emp.body.employee.id}/personal-data`).set(auth()).send({ personalData: { dateOfBirth: '2026-11-30' } }));
    // Not "in the future" at 02:00 IST on 30 Nov (it IS today); rejected for the minimum age instead.
    expect(JSON.stringify(born30.body.message)).toMatch(/at least 18/);
    expect(JSON.stringify(born30.body.message)).not.toMatch(/future/);
    await setTz('America/New_York');
    const bornNy = await atInstant(() => api().patch(`/employees/${emp.body.employee.id}/personal-data`).set(auth()).send({ personalData: { dateOfBirth: '2026-11-30' } }));
    expect(JSON.stringify(bornNy.body.message)).toMatch(/future/);
  });
  it('field visits: a self-planned visit dated 29 Nov lapses by the 02:00 IST sweep on 30 Nov, but not for New York', async () => {
    const svc = app.get(FieldVisitsService);
    const person = await prisma.user.findFirstOrThrow({ where: { email: 'tz-person@example.test' } });
    const mk = (day: string) => prisma.fieldVisit.create({ data: { organizationId: org, employeeId: person.id, createdById: person.id, clientName: `V ${day}`, scheduledFor: day, status: 'PENDING_APPROVAL' } as never });
    await setTz('America/New_York');
    const ny = await mk('2026-11-29');
    await atInstant(() => svc.closeStale());
    expect((await prisma.fieldVisit.findUniqueOrThrow({ where: { id: ny.id } })).status).toBe('PENDING_APPROVAL');
    await setTz('Asia/Kolkata');
    await atInstant(() => svc.closeStale());
    expect((await prisma.fieldVisit.findUniqueOrThrow({ where: { id: ny.id } })).status).toBe('REJECTED');
  });
});
