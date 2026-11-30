import * as fs from 'fs';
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
import { EmployeeTimelineService } from '../src/employee-timeline/employee-timeline.service';

const PASSWORD = 'TestPass123!';
interface Event { id: string; eventKey: string; title: string; category: string; description: string; occurredAt: string }

describe('Career Timeline events (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let org: string;
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });

  // A working day (Tuesday to Thursday) `weeks` weeks ahead.
  const day = (weeks: number, offset = 0) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + weeks * 7);
    while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const dmy = (ymd: string) => ymd.split('-').reverse().join('-');
  const arrange = (body: Record<string, unknown>) => api().put('/attendance/work-arrangement').set(as('emp')).send(body);
  const wfh = (date: string, extra: Record<string, unknown> = {}) => arrange({ date, workArrangement: 'WFH', reason: 'At home', ...extra });
  const events = async (eventKey?: string) =>
    prisma.employeeTimeline.findMany({ where: { employeeId: people.emp.id, ...(eventKey && { eventKey }) }, orderBy: { occurredAt: 'asc' } });
  const clear = async () => {
    await prisma.employeeTimeline.deleteMany({ where: { employeeId: people.emp.id } });
    await prisma.attendance.deleteMany({ where: { employeeId: people.emp.id } });
  };
  const page = async (query: Record<string, unknown> = {}) =>
    (await api().get(`/employees/${people.emp.id}/timeline`).query(query).set(as('emp')).expect(200)).body as { data: Event[]; total: number };

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Timeline Org', name: 'Founder', email: 'tl-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'tl-admin@example.test' } });
    org = founder.organizationId;
    await prisma.organization.update({ where: { id: org }, data: { enableWFH: true } });
    people.admin = { id: founder.id, token: (await api().post('/auth/login').send({ email: 'tl-admin@example.test', password: PASSWORD })).body.accessToken };
    const res = await api().post('/employees').set(as('admin')).send({ name: 'Tl Person', email: 'tl-emp@example.test', joiningDate: '2025-01-01' });
    expect(res.status).toBe(201);
    people.emp = { id: res.body.employee.id, token: (await api().post('/auth/login').send({ email: 'tl-emp@example.test', password: res.body.generatedPassword })).body.accessToken };
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('one request is one event, naming its day', async () => {
    await clear();
    await wfh(day(2)).expect(200);
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0].description).toBe(`Requested Work From Home for ${dmy(day(2))}.`);
  });

  it('the same single day sent again, one after another or all at once, adds nothing', async () => {
    await clear();
    const all = await Promise.all(Array.from({ length: 6 }, () => wfh(day(2))));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    await wfh(day(2)).expect(409);
    expect(await events('WFH_REQUESTED')).toHaveLength(1);
  });

  it('the same range sent six times at once is recorded once', async () => {
    await clear();
    const all = await Promise.all(Array.from({ length: 6 }, () => wfh(day(3), { endDate: day(3, 2) })));
    expect(all.map((r) => r.status).sort()).toEqual(expect.arrayContaining([200]));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    expect(all.filter((r) => r.status >= 500)).toHaveLength(0);
    const rows = await events('WFH_REQUESTED');
    expect(rows).toHaveLength(1);
    expect((rows[0].metadata as { days: string[] }).days).toEqual([day(3), day(3, 1), day(3, 2)]);
    expect(await prisma.attendance.count({ where: { employeeId: people.emp.id, workArrangementStatus: 'PENDING' } })).toBe(3);
  });

  it('separate requests, and a withdrawal followed by a new request, are all kept', async () => {
    await clear();
    await wfh(day(2)).expect(200);
    await wfh(day(2, 1)).expect(200);
    await arrange({ date: day(2), workArrangement: 'OFFICE' }).expect(200);
    await wfh(day(2)).expect(200);
    expect((await events()).map((e) => e.eventKey)).toEqual(['WFH_REQUESTED', 'WFH_REQUESTED', 'WFH_WITHDRAWN', 'WFH_REQUESTED']);
  });

  it('a withdrawal sent twice at once is recorded once', async () => {
    await clear();
    await wfh(day(2)).expect(200);
    await Promise.all(Array.from({ length: 4 }, () => arrange({ date: day(2), workArrangement: 'OFFICE' })));
    expect(await events('WFH_WITHDRAWN')).toHaveLength(1);
  });

  it('a decision sent several times at once is recorded once, naming the day (single day and range)', async () => {
    await clear();
    await wfh(day(2)).expect(200);
    const row = await prisma.attendance.findFirstOrThrow({ where: { employeeId: people.emp.id, date: day(2) } });
    const single = await Promise.all(Array.from({ length: 4 }, () => api().patch(`/attendance/work-arrangement/${row.id}/review`).set(as('admin')).send({ decision: 'APPROVED', comments: 'Fine' })));
    expect(single.filter((r) => r.status === 200)).toHaveLength(1);
    let approved = await events('WFH_APPROVED');
    expect(approved).toHaveLength(1);
    expect(approved[0].description).toBe(`Work From Home for ${dmy(day(2))} approved. Fine`);

    const range = await wfh(day(4), { endDate: day(4, 1) }).expect(200);
    const group = await Promise.all(Array.from({ length: 4 }, () => api().patch(`/attendance/work-arrangement/group/${(range.body as { requestId: string }).requestId}/review`).set(as('admin')).send({ decision: 'APPROVED' })));
    expect(group.filter((r) => r.status === 200)).toHaveLength(1);
    approved = await events('WFH_APPROVED');
    expect(approved).toHaveLength(2);
    expect(approved[1].description).toContain(`${dmy(day(4))} to ${dmy(day(4, 1))} (2 days) approved.`);
  });

  it('a comp-off claim reads as requested, and only its approval as granted; a rejection reads as rejected', async () => {
    await clear();
    const ago = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 3 - n); return d.toISOString().slice(0, 10); };
    await prisma.holiday.createMany({ data: [0, 1].map((n) => ({ organizationId: org, name: `Worked ${n}`, date: ago(n), year: Number(ago(n).slice(0, 4)), departmentId: null, type: 'COMPANY', isOptional: false, isActive: true })) as never });
    const claim = async (date: string) => ((await api().post('/comp-offs').set(as('emp')).send({ earnedForDate: date, reason: 'worked' }).expect(201)).body as { id: string }).id;
    const decide = (id: string, decision: string, comments: string) => api().patch(`/comp-offs/${id}/review`).set(as('admin')).send({ decision, comments }).expect(200);
    const first = await claim(ago(0));
    expect((await events()).map((e) => e.title)).toEqual(['Comp-Off Requested']);
    await decide(first, 'APPROVED', 'Thanks');
    await decide(await claim(ago(1)), 'REJECTED', 'Not agreed');
    expect((await events()).map((e) => [e.title, e.description])).toEqual([
      ['Comp-Off Requested', `Comp-off requested for ${dmy(ago(0))}.`],
      ['Comp-Off Granted', `Comp-off for ${dmy(ago(0))} approved. Thanks`],
      ['Comp-Off Requested', `Comp-off requested for ${dmy(ago(1))}.`],
      ['Comp-Off Rejected', `Comp-off for ${dmy(ago(1))} rejected. Not agreed`],
    ]);
  });

  it('files live tracking under Employment, and comp-off steps under their own names', async () => {
    await clear();
    const timeline = app.get(EmployeeTimelineService);
    for (const eventKey of ['FIELD_TRACKING_ENABLED', 'FIELD_TRACKING_DISABLED', 'COMP_OFF_REQUESTED', 'COMP_OFF_GRANTED', 'COMP_OFF_REJECTED', 'WFH_REQUESTED']) {
      await timeline.logEvent({ organizationId: org, employeeId: people.emp.id, eventKey });
    }
    expect((await events()).map((e) => [e.title, e.category])).toEqual([
      ['Live Tracking Turned On', 'EMPLOYMENT'], ['Live Tracking Turned Off', 'EMPLOYMENT'],
      ['Comp-Off Requested', 'ATTENDANCE_LEAVE'], ['Comp-Off Granted', 'ATTENDANCE_LEAVE'], ['Comp-Off Rejected', 'ATTENDANCE_LEAVE'],
      ['Work From Home Requested', 'ATTENDANCE_LEAVE'],
    ]);
  });

  it('category totals add up to All, and pages cover every event exactly once, even with identical times', async () => {
    await clear();
    const at = new Date('2026-11-02T18:30:00.000Z');
    const timeline = app.get(EmployeeTimelineService);
    for (let i = 0; i < 7; i += 1) await timeline.logEvent({ organizationId: org, employeeId: people.emp.id, eventKey: i < 4 ? 'WFH_REQUESTED' : i < 6 ? 'FIELD_TRACKING_ENABLED' : 'EMPLOYEE_RECORD_CREATED', occurredAt: at });
    const everything = await page();
    expect(everything.total).toBe(7);
    let sum = 0;
    for (const category of ['ATTENDANCE_LEAVE', 'EMPLOYMENT', 'RECRUITMENT', 'PAYROLL']) sum += (await page({ category })).total;
    expect(sum).toBe(7);
    const ids: string[] = [];
    for (let n = 1; n <= 4; n += 1) ids.push(...(await page({ page: n, limit: 2 })).data.map((e) => e.id));
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual(everything.data.map((e) => e.id));
  });

  it('the migration relabels old rows without adding, removing or re-dating any', async () => {
    await clear();
    const old = (eventKey: string, category: string, title: string, description: string) =>
      prisma.employeeTimeline.create({ data: { organizationId: org, employeeId: people.emp.id, eventKey, category: category as 'EMPLOYMENT', title, description, occurredAt: new Date('2026-11-05T10:00:00Z') } });
    const made = [
      await old('FIELD_TRACKING_ENABLED', 'ATTENDANCE_LEAVE', 'Live Tracking Turned On', ''),
      await old('COMP_OFF_GRANTED', 'ATTENDANCE_LEAVE', 'Comp-Off Granted', 'Comp-off earned for 07-11-2026.'),
      await old('COMP_OFF_GRANTED', 'ATTENDANCE_LEAVE', 'Comp-Off Granted', 'Comp-off request approved.'),
      await old('COMP_OFF_GRANTED', 'ATTENDANCE_LEAVE', 'Comp-Off Granted', 'Comp-off request rejected.'),
      await old('WFH_REQUESTED', 'ATTENDANCE_LEAVE', 'Work From Home Requested', 'Requested Work From Home for 03-11-2026.'),
    ];
    const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20270211090000_timeline_event_corrections/migration.sql'), 'utf8');
    const statements = sql.split('\n').filter((line) => !line.startsWith('--')).join('\n').split(';').map((s) => s.trim()).filter(Boolean);
    for (let run = 0; run < 2; run += 1) for (const statement of statements) await prisma.$executeRawUnsafe(statement);
    const after = await Promise.all(made.map((m) => prisma.employeeTimeline.findUniqueOrThrow({ where: { id: m.id } })));
    expect(after.map((e) => [e.eventKey, e.title, e.category])).toEqual([
      ['FIELD_TRACKING_ENABLED', 'Live Tracking Turned On', 'EMPLOYMENT'],
      ['COMP_OFF_REQUESTED', 'Comp-Off Requested', 'ATTENDANCE_LEAVE'],
      ['COMP_OFF_GRANTED', 'Comp-Off Granted', 'ATTENDANCE_LEAVE'],
      ['COMP_OFF_REJECTED', 'Comp-Off Rejected', 'ATTENDANCE_LEAVE'],
      ['WFH_REQUESTED', 'Work From Home Requested', 'ATTENDANCE_LEAVE'],
    ]);
    expect(after.map((e) => [e.description, e.occurredAt.toISOString()])).toEqual(made.map((e) => [e.description, e.occurredAt.toISOString()]));
    expect(await events()).toHaveLength(5);
  });
});
