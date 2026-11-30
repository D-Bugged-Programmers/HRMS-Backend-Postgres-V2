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
interface Row { id: string; employeeId: string; status: string; approvedLwd: string | null; decidedAt: string | null; withdrawalStatus: string | null; withdrawalDecidedAt: string | null; employee?: { name: string } }

describe('Resignation visibility and cancelled status (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let organizationId: string;
  const people: Record<string, { id: string; token: string }> = {};
  const ids: Record<string, string> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const ymd = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
  const team = async (who: string) => ((await api().get('/resignations/team').set(as(who)).expect(200)).body as Row[]).map((r) => r.employee!.name).sort();
  const detail = (who: string, subject: string) => api().get(`/resignations/${ids[subject]}`).set(as(who));
  const user = (key: string, data: Record<string, unknown>) => prisma.user.update({ where: { id: people[key].id }, data });

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Resign Scope Org', name: 'Founder', email: 'rv-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'rv-admin@example.test' } });
    organizationId = founder.organizationId;
    people.admin = { id: founder.id, token: (await api().post('/auth/login').send({ email: 'rv-admin@example.test', password: PASSWORD })).body.accessToken };
    const names: Record<string, [string, string?]> = {
      manager: ['Main Manager', 'MANAGER'], other: ['Other Manager', 'MANAGER'], hr: ['People Hr', 'HR'], direct: ['Direct Report'], extra: ['Additional Report'],
      indirect: ['Indirect Report'], mate: ['Department Mate'], outsider: ['Outside Person'], gone: ['Former Report'], flow: ['Flow Report'],
    };
    for (const [key, [name, role]] of Object.entries(names)) {
      const res = await api().post('/employees').set(as('admin')).send({ name, email: `rv-${key}@example.test`, personalEmail: `rv-${key}.p@example.test`, joiningDate: '2025-01-01', ...(role && { role }) });
      expect(res.status).toBe(201);
      people[key] = { id: res.body.employee.id, token: (await api().post('/auth/login').send({ email: `rv-${key}@example.test`, password: res.body.generatedPassword })).body.accessToken };
    }
    const department = await prisma.department.create({ data: { organizationId, name: 'Shared Dept', code: 'SHD', departmentHeadId: people.manager.id } });
    await user('manager', { departmentId: department.id });
    await user('direct', { reportingManagerId: people.manager.id });
    await user('extra', { reportingManagerId: people.other.id, additionalReportingManagerIds: [people.manager.id] });
    await user('indirect', { reportingManagerId: people.direct.id });
    await user('mate', { departmentId: department.id, reportingManagerId: people.other.id });
    await user('gone', { reportingManagerId: people.manager.id });
    await user('flow', { reportingManagerId: people.manager.id });
    for (const key of ['direct', 'extra', 'indirect', 'mate', 'outsider', 'gone']) {
      ids[key] = (await prisma.resignation.create({ data: { organizationId, employeeId: people[key].id, submittedOn: ymd(-20), requestedLwd: ymd(20), reason: `private reason of ${key}` } })).id;
    }
    // Left the company: deactivated, with the manager still on the record.
    await user('gone', { isActive: false });
  }, 240000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "resignations", "offboarding_cases", "settlements", "payroll_runs", "employee_assets", "employment_status_history", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('team list: current direct reports only, by primary or additional manager', async () => {
    expect(await team('manager')).toEqual(['Additional Report', 'Direct Report']);
  });

  it('indirect reports, department mates, outsiders and people who have left are not listed, even for a department head', async () => {
    const seen = await team('manager');
    for (const name of ['Indirect Report', 'Department Mate', 'Outside Person', 'Former Report']) expect(seen).not.toContain(name);
    // Direct calls for those records are refused the same way, revealing nothing.
    for (const subject of ['indirect', 'mate', 'outsider', 'gone']) {
      const res = await detail('manager', subject).expect(404);
      expect(JSON.stringify(res.body)).not.toContain('private reason');
    }
    for (const subject of ['direct', 'extra']) await detail('manager', subject).expect(200);
  });

  it('HR (heading no department) and Admin still see the person who left', async () => {
    for (const who of ['hr', 'admin']) {
      await detail(who, 'gone').expect(200);
      const all = (await api().get('/resignations').set(as(who)).expect(200)).body as { data: Row[] };
      expect(all.data.map((r) => r.id)).toContain(ids.gone);
    }
  });

  it('someone serving notice (still active) stays on the team list', async () => {
    await user('direct', { employmentStatus: 'RESIGNED', exitDate: ymd(20) });
    expect(await team('manager')).toContain('Direct Report');
  });

  it('an employee sees only their own, whatever they ask for', async () => {
    const mine = (await api().get('/resignations/mine').query({ employeeId: people.outsider.id }).set(as('mate')).expect(200)).body as Row[];
    expect(mine.map((r) => r.id)).toEqual([ids.mate]);
    await detail('mate', 'outsider').expect(404);
    expect(await team('mate')).toEqual([]);
    await api().get('/resignations').set(as('mate')).expect(403);
    await api().get('/resignations').set(as('manager')).expect(403);
    await api().get('/resignations/team').expect(401);
  });

  it('changing the reporting manager moves what each manager can see', async () => {
    await user('direct', { reportingManagerId: people.other.id });
    await user('extra', { additionalReportingManagerIds: [] });
    expect(await team('manager')).toEqual([]);
    await detail('manager', 'direct').expect(404);
    expect(await team('other')).toEqual(['Additional Report', 'Department Mate', 'Direct Report']);
  });

  it('approved then cancelled: the status is cancelled, and the approval stays on the record as history', async () => {
    await api().post(`/employee-salary/${people.flow.id}/structure`).set(as('admin')).send({ componentCode: 'BASIC', fixedAmount: 30000, effectiveFrom: '2026-01-01' }).expect(201);
    const id = ((await api().post('/resignations').set(as('flow')).send({ requestedLwd: ymd(40), noticePeriodDays: 30, reason: 'Relocating' }).expect(201)).body as Row).id;
    const read = async () => ((await api().get('/resignations/team').set(as('manager')).expect(200)).body as Row[]).find((r) => r.id === id)!;
    expect(await read()).toMatchObject({ status: 'PENDING', approvedLwd: null, decidedAt: null });
    await api().patch(`/resignations/${id}/approve`).set(as('manager')).send({ approvedLwd: ymd(40) }).expect(403);
    await api().patch(`/resignations/${id}/approve`).set(as('admin')).send({ approvedLwd: ymd(40) }).expect(200);
    const approved = await read();
    expect(approved).toMatchObject({ status: 'APPROVED', approvedLwd: ymd(40) });
    expect(approved.decidedAt).toBeTruthy();
    await api().post(`/resignations/${id}/withdrawal-request`).set(as('flow')).send({ reason: 'Staying after all' }).expect(201);
    await api().patch(`/resignations/${id}/withdrawal-request/decision`).set(as('admin')).send({ decision: 'APPROVE' }).expect(200);
    const listed = await read();
    const opened = (await api().get(`/resignations/${id}`).set(as('manager')).expect(200)).body as Row;
    for (const row of [listed, opened]) {
      expect(row).toMatchObject({ status: 'WITHDRAWN', approvedLwd: ymd(40), decidedAt: approved.decidedAt, withdrawalStatus: 'APPROVED' });
      expect(row.withdrawalDecidedAt).toBeTruthy();
    }
  });
});
