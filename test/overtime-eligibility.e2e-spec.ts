import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { createValidationPipe } from '../src/common/validation-pipe';

const PASSWORD = 'TestPass123!';
const ALL = ['REGULAR', 'HOLIDAY', 'WEEKEND', 'NIGHT'];
interface Eligibility { date: string; dayKind: string | null; types: { type: string; rate: number }[]; blocker: string | null; nightFromPunch: boolean }

describe('Overtime eligibility by date (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let org: string;
  let email = '';
  let password = '';
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const ago = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  // The nth most recent past date (at least 2 days back) falling on a weekday (0 = Sunday).
  const past = (weekday: number, nth = 0) => {
    let found = 0;
    for (let n = 2; n < 120; n += 1) if (new Date(`${ago(n)}T00:00:00Z`).getUTCDay() === weekday && found++ === nth) return ago(n);
    throw new Error('no date');
  };
  const punch = (date: string, extra: Record<string, unknown> = {}) =>
    prisma.attendance.create({ data: { organizationId: org, employeeId: people.emp.id, date, status: 'PRESENT', workDurationMinutes: 600, inTime: new Date(`${date}T03:30:00Z`), outTime: new Date(`${date}T13:30:00Z`), ...extra } });
  const ask = async (date: string, who = 'emp') => (await api().get('/overtime/eligibility').query({ date }).set(as(who)).expect(200)).body as Eligibility;
  const offered = async (date: string) => (await ask(date)).types.map((t) => t.type);
  const claim = (date: string, type: string, hours = 2) => api().post('/overtime').set(as('emp')).send({ date, type, hours });
  const records = (date: string) => prisma.overtimeRecord.findMany({ where: { employeeId: people.emp.id, date } });

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Overtime Org', name: 'Founder', email: 'ot-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'ot-admin@example.test' } });
    org = founder.organizationId;
    await prisma.salaryComponent.updateMany({ where: { organizationId: org, code: 'OVERTIME_PAY' }, data: { isActive: true } });
    await prisma.organization.update({ where: { id: org }, data: { timezone: 'Asia/Kolkata' } });
    people.admin = { id: founder.id, token: (await api().post('/auth/login').send({ email: 'ot-admin@example.test', password: PASSWORD })).body.accessToken };
    email = 'ot-emp@example.test';
    const res = await api().post('/employees').set(as('admin')).send({ name: 'Ot Person', email, joiningDate: '2025-01-01' });
    expect(res.status).toBe(201);
    password = res.body.generatedPassword;
    people.emp = { id: res.body.employee.id, token: (await api().post('/auth/login').send({ email, password })).body.accessToken };
    // This person's weekly off is Wednesday: Saturday and Sunday are working days for them.
    await prisma.user.update({ where: { id: people.emp.id }, data: { weeklyOffsOverride: [3] } });
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  // For one date: every type that is not offered is refused when sent directly; an offered one is accepted.
  async function agrees(date: string, dayKind: string, expected: string[]) {
    const e = await ask(date);
    expect(e).toMatchObject({ date, dayKind, blocker: null });
    expect(e.types.map((t) => t.type)).toEqual(expected);
    expect(e.types.every((t) => t.rate > 0)).toBe(true);
    for (const type of ALL.filter((t) => !expected.includes(t))) {
      const res = await claim(date, type).expect(400);
      expect(String(res.body.message)).toContain('must be logged as');
    }
    expect(await records(date)).toHaveLength(0);
    await claim(date, expected[0]).expect(201);
    expect(await records(date)).toMatchObject([{ type: expected[0] }]);
  }

  it('a working Saturday and Sunday allow Regular and Night only: weekends are not assumed to be off', async () => {
    for (const weekday of [6, 0]) {
      const date = past(weekday);
      await punch(date);
      await agrees(date, 'WORKING', ['REGULAR', 'NIGHT']);
    }
  });

  it('the configured weekly off (a Wednesday) allows Weekend only', async () => {
    const date = past(3);
    await punch(date, { status: 'WEEKLY_OFF' });
    await agrees(date, 'WEEKLY_OFF', ['WEEKEND']);
  });

  it('a holiday allows Holiday only, even on the weekly off; another department’s holiday does not count', async () => {
    const holiday = (date: string, departmentId: string | null) => prisma.holiday.create({ data: { organizationId: org, name: `H ${date}`, date, year: Number(date.slice(0, 4)), departmentId, type: 'COMPANY', isOptional: false, isActive: true } as never });
    const onWorkday = past(1);
    const onWeeklyOff = past(3, 1);
    for (const date of [onWorkday, onWeeklyOff]) { await holiday(date, null); await punch(date, { status: 'HOLIDAY' }); await agrees(date, 'HOLIDAY', ['HOLIDAY']); }
    const other = await prisma.department.create({ data: { organizationId: org, name: 'Elsewhere', code: 'ELS' } });
    const theirs = past(2);
    await holiday(theirs, other.id);
    await punch(theirs);
    expect(await offered(theirs)).toEqual(['REGULAR', 'NIGHT']);
  });

  it('one record per day: afterwards nothing is offered, and the same reason refuses a second claim', async () => {
    const date = past(6);
    const e = await ask(date);
    expect(e.types).toEqual([]);
    expect(e.blocker).toContain('An overtime record already exists');
    expect(String((await claim(date, 'REGULAR').expect(409)).body.message)).toBe(e.blocker);
  });

  it('no punch, a future date, or an unusable working day: nothing offered, with the reason', async () => {
    const noPunch = past(4, 3);
    expect(await ask(noPunch)).toMatchObject({ types: [], blocker: expect.stringContaining('no attendance') });
    await claim(noPunch, 'REGULAR').expect(400);
    const future = ago(-3);
    expect(await ask(future)).toMatchObject({ types: [], blocker: expect.stringContaining('has not happened yet') });
    await claim(future, 'REGULAR').expect(400);
    const missingOut = past(4);
    await punch(missingOut, { status: 'INCOMPLETE' });
    const e = await ask(missingOut);
    expect(e.types).toEqual([]);
    expect(e.blocker).toContain('marked incomplete');
    await claim(missingOut, 'NIGHT').expect(400);
  });

  it('weekend work already claimed as comp-off is not offered again as overtime', async () => {
    const date = past(3, 2);
    await punch(date, { status: 'WEEKLY_OFF' });
    await prisma.compOff.create({ data: { organizationId: org, employeeId: people.emp.id, earnedForDate: date, daysEarned: 1, status: 'PENDING' } });
    expect(await ask(date)).toMatchObject({ dayKind: 'WEEKLY_OFF', types: [], blocker: expect.stringContaining('comp-off was already claimed') });
    await claim(date, 'WEEKEND').expect(409);
  });

  it('keeps the server’s hour rules: zero, negative, over 24 and more than was worked are refused; decimals are kept', async () => {
    const date = past(5);
    await punch(date, { workDurationMinutes: 600 });
    for (const hours of [0, -2, 25, 11]) await claim(date, 'REGULAR', hours).expect(400);
    expect(await records(date)).toHaveLength(0);
    await claim(date, 'REGULAR', 2.5).expect(201);
    expect((await records(date))[0].hours).toBe(2.5);
  });

  it('only the signed-in person’s calendar is used, a date is required, and sign-in too', async () => {
    const wednesday = past(3, 3);
    await punch(wednesday);
    // The Admin has the company default week: the same Wednesday is not their weekly off.
    expect((await ask(wednesday, 'admin')).dayKind).not.toBe('WEEKLY_OFF');
    await api().get('/overtime/eligibility').set(as('emp')).expect(400);
    await api().get('/overtime/eligibility').query({ date: '2026-02-30' }).set(as('emp')).expect(400);
    await api().get('/overtime/eligibility').query({ date: wednesday }).expect(401);
  });

  it('“today” is the company’s date: just after midnight in India, that day is not in the future', async () => {
    const utcDay = ago(0);
    const next = new Date(`${utcDay}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const indiaDay = next.toISOString().slice(0, 10);
    jest.useFakeTimers({ now: new Date(`${utcDay}T19:00:00Z`), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
    try {
      people.emp.token = (await api().post('/auth/login').send({ email, password })).body.accessToken;
      expect((await ask(indiaDay)).blocker ?? '').not.toContain('has not happened yet');
    } finally {
      jest.useRealTimers();
      people.emp.token = (await api().post('/auth/login').send({ email, password })).body.accessToken;
    }
  });

  it('with Overtime Pay off, nothing is offered', async () => {
    await prisma.salaryComponent.updateMany({ where: { organizationId: org, code: 'OVERTIME_PAY' }, data: { isActive: false } });
    expect(await ask(past(5, 2))).toMatchObject({ types: [], blocker: expect.stringContaining('turned off') });
  });
});
