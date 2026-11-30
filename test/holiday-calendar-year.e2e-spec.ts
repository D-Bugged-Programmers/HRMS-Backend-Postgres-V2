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
describe('Holiday calendar data the app builds its year view from (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string;
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (w: string) => ({ Authorization: `Bearer ${people[w].token}` });
  const check = async (w: string, dates: string) => (await api().get('/holidays/weekly-off-check').query({ dates }).set(as(w)).expect(200)).body as { self: boolean; days: Record<string, { off: { name: string }[]; working: { name: string }[] }> };

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Cal Org', name: 'Founder', email: 'hc-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'hc-admin@example.test' } }); org = f.organizationId;
    people.admin = { id: f.id, token: (await api().post('/auth/login').send({ email: 'hc-admin@example.test', password: PASSWORD })).body.accessToken };
    // Three schedules: Saturdays off (HQ), Saturdays worked (Ops), 2nd and 4th Saturday off (Alt).
    const dept = (name: string, code: string, weeklyOffs: unknown) => prisma.department.create({ data: { organizationId: org, name, code, weeklyOffs: weeklyOffs as never } });
    const hq = await dept('HQ', 'HQ', [0, 6]); const ops = await dept('Ops', 'OPS', [0]); const alt = await dept('Alt', 'ALT', [0, { day: 6, occurrences: [2, 4] }]);
    for (const [k, d] of [['hq', hq], ['ops', ops], ['alt', alt]] as const) {
      const r = await api().post('/employees').set(as('admin')).send({ name: `Cal ${k === 'hq' ? 'Hq' : k === 'ops' ? 'Ops' : 'Alt'}`, email: `hc-${k}@example.test`, joiningDate: '2025-01-01', departmentId: d.id });
      expect(r.status).toBe(201);
      people[k] = { id: r.body.employee.id, token: (await api().post('/auth/login').send({ email: `hc-${k}@example.test`, password: r.body.generatedPassword })).body.accessToken };
    }
    const h = (name: string, date: string, isOptional = false) => ({ organizationId: org, name, date, year: Number(date.slice(0, 4)), departmentId: null, type: 'COMPANY', isOptional, isActive: true });
    await prisma.holiday.createMany({ data: [
      h('Xmas', '2026-12-25'), h('Republic Day', '2027-01-26'), h('Maharashtra Day', '2027-05-01'), h('Diwali B', '2027-11-11'), h('Diwali A', '2027-11-10'), h('Holi', '2027-03-22', true), h('Xmas', '2027-12-25'),
    ] as never });
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  it('the holidays of a year are that year only, in date order', async () => {
    const r = (await api().get('/holidays').query({ year: 2027 }).set(as('ops')).expect(200)).body;
    const list = (Array.isArray(r) ? r : r.data) as { name: string; date: string }[];
    expect(list.map((x) => x.date)).toEqual(['2027-01-26', '2027-03-22', '2027-05-01', '2027-11-10', '2027-11-11', '2027-12-25']);
    expect(list.some((x) => x.date.startsWith('2026'))).toBe(false);
    const years = (await api().get('/holidays/years').set(as('ops')).expect(200)).body as number[];
    expect(years).toEqual(expect.arrayContaining([2026, 2027]));
  });
  it('Maharashtra Day (Saturday 1 May 2027) is a weekly off for HQ and not for Ops, from each person\'s own schedule', async () => {
    const hq = await check('hq', '2027-05-01,2027-01-26');
    expect({ self: hq.self, off: hq.days['2027-05-01'].off.length, working: hq.days['2027-05-01'].working.length }).toEqual({ self: true, off: 1, working: 0 });
    expect(hq.days['2027-01-26'].off).toHaveLength(0);
    const ops = await check('ops', '2027-05-01');
    expect({ off: ops.days['2027-05-01'].off.length, working: ops.days['2027-05-01'].working.length }).toEqual({ off: 0, working: 1 });
  });
  it('alternate Saturdays follow the department schedule: the 1st Saturday is worked, the 2nd is off', async () => {
    const alt = await check('alt', '2027-05-01,2027-05-08');
    expect(alt.days['2027-05-01'].off).toHaveLength(0);   // 1st Saturday of May 2027
    expect(alt.days['2027-05-08'].off).toHaveLength(1);   // 2nd Saturday
  });
  it('HR sees every schedule: Maharashtra Day is off for some departments and worked by others', async () => {
    const hr = await check('admin', '2027-05-01,2027-01-26,2027-12-25');
    expect(hr.self).toBe(false);
    const may = hr.days['2027-05-01'];
    expect(may.off.map((g) => g.name).sort()).toEqual(['HQ', 'People without a department']); // the founder has no department: the organization default (Saturdays off) applies
    expect(may.working.map((g) => g.name).sort()).toEqual(['Alt', 'Ops']);
    expect(hr.days['2027-01-26'].off).toHaveLength(0);
  });
});
