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

// A Manager whose reporting manager is the HR Admin: HR approves the Manager's leave directly, even on a two-level
// type and with another Manager in the same department. The two-level rule is unchanged for everyone else.
describe('HR Admin as reporting manager (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let org: string;
  const people: Record<string, { id: string; token: string }> = {};
  const types: Record<string, string> = {};
  const year = new Date().getFullYear();
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const login = async (email: string, password: string) =>
    (await api().post('/auth/login').send({ email, password })).body.accessToken as string;

  const apply = async (who: string, type: string, date: string) => {
    const res = await api().post('/leaves').set(as(who)).send({ leaveType: types[type], startDate: date, endDate: date, remarks: 't' });
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 201, message: undefined });
    return res.body.id as string;
  };
  const review = async (who: string, id: string) => {
    const res = await api().patch(`/leaves/${id}/review`).set(as(who)).send({ decision: 'APPROVED', comments: '' });
    return { status: res.status, message: res.body.message as string | undefined, leaveStatus: res.body.status as string | undefined };
  };
  const balance = (who: string, type: string) =>
    prisma.leaveBalance.findFirstOrThrow({ where: { employeeId: people[who].id, leaveTypeId: types[type], year } });
  const fileGrant = async (who: string, date: string) => {
    const res = await api().post('/leave-grants/requests').set(as(who)).send({ leaveTypeId: types.event, eventDate: date, days: 5, reason: 'Event' });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const approveGrant = async (who: string, id: string) => {
    const res = await api().post(`/leave-grants/requests/${id}/approve`).set(as(who)).send({});
    return { status: res.status, message: res.body.message as string | undefined, requestStatus: res.body.status };
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'HRRM Org', name: 'Founder', email: 'hrrm-admin@example.test', password: PASSWORD });
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'hrrm-admin@example.test' } });
    org = founder.organizationId;
    people.admin = { id: founder.id, token: await login('hrrm-admin@example.test', PASSWORD) };

    const dept = await api().post('/departments').set(as('admin')).send({ name: 'HRRM Dept', code: 'HD' });
    const create = async (key: string, extra: object) => {
      const email = `hrrm-${key}@example.test`;
      const res = await api().post('/employees').set(as('admin')).send({ name: key, email, joiningDate: '2025-01-01', ...extra });
      people[key] = { id: res.body.employee.id, token: await login(email, res.body.generatedPassword) };
      // The e2e helper clears the department on create; put it back.
      if ('departmentId' in extra) await prisma.user.update({ where: { id: people[key].id }, data: { departmentId: dept.body.id } });
    };
    const departmentId = dept.body.id as string;
    await create('hr', { role: 'HR' });
    await create('mgr', { role: 'MANAGER', departmentId, reportingManagerId: people.hr.id });
    // Same department, but not in mgr's reporting line, so they cannot act on mgr's requests.
    await create('peer', { role: 'MANAGER', departmentId });
    await create('emp', { departmentId, reportingManagerId: people.mgr.id });

    const rules = { minDurationDays: 0.5, maxDurationDays: null, noticePeriodDays: 0, allowBackdated: true, maxBackdateDays: 400, allowFutureDated: true, maxAdvanceDays: null, allowHalfDay: true, sandwichLeaveApplies: false, restrictPrefixSuffixHoliday: false, maxConsecutiveDays: null, minGapBetweenRequestsDays: 0 };
    for (const [key, code, levels] of [['one', 'ONE', 1], ['two', 'TWO', 2]] as const) {
      const res = await api().post('/leave-types').set(as('admin')).send({ name: `${code} level`, code, allocationType: 'FIXED_ANNUAL', annualQuota: 10, approvalLevels: levels });
      types[key] = res.body.id;
      await prisma.leaveType.update({ where: { id: types[key] }, data: { documentsRequired: false, rules } });
    }
    const event = await api().post('/leave-types').set(as('admin')).send({ name: 'Event', code: 'EVT', allocationType: 'EVENT_BASED', annualQuota: 50, approvalLevels: 2 });
    types.event = event.body.id;
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "leave_grant_requests", "leave_grants", "leave_balances", "leave_types", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it.each([['one', `${year}-03-02`], ['two', `${year}-03-09`]])('HR approves the Manager %s-level leave and the balance is deducted', async (type, date) => {
    const id = await apply('mgr', type, date);
    expect(await review('hr', id)).toEqual({ status: 200, message: undefined, leaveStatus: 'APPROVED' });
    expect(await balance('mgr', type)).toMatchObject({ availed: 1, pending: 0 });
  });

  it('HR approves the Manager two-level event leave request', async () => {
    const id = await fileGrant('mgr', `${year}-02-02`);
    expect(await approveGrant('hr', id)).toEqual({ status: 201, message: undefined, requestStatus: 'APPROVED' });
  });

  it('unchanged: HR still waits for the Manager on their team member, then gives the final approval', async () => {
    const id = await apply('emp', 'two', `${year}-03-16`);
    expect((await review('hr', id)).status).toBe(400);
    expect(await review('mgr', id)).toMatchObject({ status: 200, leaveStatus: 'PENDING' });
    expect(await review('hr', id)).toMatchObject({ status: 200, leaveStatus: 'APPROVED' });
    expect(await balance('emp', 'two')).toMatchObject({ availed: 1, pending: 0 });
  });

  it('unchanged: HR still waits for the Manager on their team member event leave request', async () => {
    const id = await fileGrant('emp', `${year}-02-09`);
    expect((await approveGrant('hr', id)).status).toBe(403);
    expect(await approveGrant('mgr', id)).toMatchObject({ status: 201, requestStatus: 'PENDING' });
    expect(await approveGrant('hr', id)).toMatchObject({ status: 201, requestStatus: 'APPROVED' });
  });
});
