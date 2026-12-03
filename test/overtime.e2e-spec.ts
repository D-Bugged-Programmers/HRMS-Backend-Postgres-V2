import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

interface AuthBody {
  accessToken: string;
}
interface EmployeeCreateBody {
  employee: { id: string };
  generatedPassword: string;
}
interface OvertimeBody {
  id: string;
  type: string;
  rateMultiplier: number;
  status: string;
  employeeId: string;
  employee?: { id: string; name: string; employeeId: string };
}

const PASSWORD = 'TestPass123!';

describe('Overtime (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let employeeToken: string;
  let employeeId: string;
  let otherEmployeeToken: string;
  let otherEmployeeId: string;
  let managerToken: string;
  let managerId: string;
  let deptEmployeeId: string;
  let deptEmployeeToken: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    prisma = app.get(PrismaService);

    await request(app.getHttpServer()).post('/auth/register').send({
      organizationName: 'Overtime E2E Org',
      name: 'Founder',
      email: 'ot-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'ot-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'HR Person', email: 'ot-e2e-hr@example.test', role: 'HR' });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'ot-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Plain Employee', email: 'ot-e2e-emp@example.test' });
    const empBody = empCreate.body as EmployeeCreateBody;
    employeeId = empBody.employee.id;
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'ot-e2e-emp@example.test',
        password: empBody.generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;

    const otherCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Other Employee', email: 'ot-e2e-other@example.test' });
    otherEmployeeId = (otherCreate.body as EmployeeCreateBody).employee.id;
    const otherLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'ot-e2e-other@example.test',
        password: (otherCreate.body as EmployeeCreateBody).generatedPassword,
      });
    otherEmployeeToken = (otherLogin.body as AuthBody).accessToken;

    const dept = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Engineering', code: 'ENG' });
    const departmentId = (dept.body as { id: string }).id;

    const managerCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Eng Manager',
        email: 'ot-e2e-manager@example.test',
        role: 'MANAGER',
        departmentId,
      });
    managerId = (managerCreate.body as EmployeeCreateBody).employee.id;
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'ot-e2e-manager@example.test',
        password: (managerCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const deptEmpCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Dept Employee',
        email: 'ot-e2e-dept-emp@example.test',
        departmentId,
      });
    deptEmployeeId = (deptEmpCreate.body as EmployeeCreateBody).employee.id;
    // A manager sees the people who report to them.
    await prisma.user.update({
      where: { id: deptEmployeeId },
      data: { reportingManagerId: managerId },
    });
    const deptEmpLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'ot-e2e-dept-emp@example.test',
        password: (deptEmpCreate.body as EmployeeCreateBody).generatedPassword,
      });
    deptEmployeeToken = (deptEmpLogin.body as AuthBody).accessToken;

    // Overtime must be backed by a worked day and follow the calendar: seed 10 worked hours on every date the tests
    // log for, and make 3 July a company holiday.
    const orgId = (
      await prisma.user.findFirstOrThrow({ where: { id: employeeId } })
    ).organizationId;
    await prisma.holiday.create({
      data: {
        organizationId: orgId,
        name: 'Test Holiday',
        date: '2026-07-03',
        year: 2026,
      },
    });
    const workedDates = [
      '2026-07-02',
      '2026-07-03',
      '2026-07-05',
      '2026-07-06',
      '2026-07-07',
      '2026-07-10',
      '2026-07-13',
      '2026-07-20',
      '2026-07-21',
      '2026-07-08',
      '2026-07-09',
    ];
    for (const id of [employeeId, managerId, deptEmployeeId]) {
      await prisma.attendance.createMany({
        data: workedDates.map((date) => ({
          organizationId: orgId,
          employeeId: id,
          date,
          status: 'PRESENT' as const,
          workDurationMinutes: 600,
        })),
      });
    }
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "overtime_records", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it("the Admin's overtime policy is validated, exposed to the log form and enforced", async () => {
    const setPolicy = (overtimePolicy: object) =>
      request(app.getHttpServer())
        .patch('/organizations/settings/policies')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ orgPayrollAttendancePrefs: { overtimePolicy } });
    await setPolicy({ roundingMinutes: 7 }).expect(400);
    await setPolicy({ creationMode: 'NEVER' }).expect(400);

    await setPolicy({ maxHoursPerMonth: 1, capMode: 'BLOCK' }).expect(200);
    const policy = await request(app.getHttpServer())
      .get('/overtime/policy')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(policy.body).toMatchObject({ maxHoursPerMonth: 1 });
    const blocked = await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-06-01', hours: 3, type: 'REGULAR' })
      .expect(400);
    expect(JSON.stringify(blocked.body)).toMatch(/per month/);

    await setPolicy({ creationMode: 'AUTO', maxHoursPerMonth: '' }).expect(200);
    await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-06-02', hours: 1, type: 'REGULAR' })
      .expect(400);

    // Back to the default so the remaining tests log as before.
    await setPolicy({ creationMode: 'BOTH' }).expect(200);
  });

  it('rejects hours outside (0, 24]', async () => {
    await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-07-01', hours: 25, type: 'REGULAR' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-07-01', hours: 0, type: 'REGULAR' })
      .expect(400);
  });

  it.each([
    ['REGULAR', 2, '2026-07-02'],
    ['HOLIDAY', 2, '2026-07-03'],
    ['WEEKEND', 2, '2026-07-05'],
    ['NIGHT', 2, '2026-07-06'],
  ])(
    // Distinct dates per case — one overtime record per employee/day is now
    // enforced (unique constraint), so these can't all share a date.
    'derives the correct rateMultiplier for type %s',
    async (type, expectedMultiplier, date) => {
      const res = await request(app.getHttpServer())
        .post('/overtime')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ date, hours: 2, type })
        .expect(201);
      const body = res.body as OvertimeBody;
      expect(body.type).toBe(type);
      expect(body.rateMultiplier).toBe(expectedMultiplier);
      expect(body.employeeId).toBe(employeeId);
      expect(body.status).toBe('PENDING');
    },
  );

  it('rejects a second overtime log for a day that already has one', async () => {
    await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-07-10', hours: 1, type: 'REGULAR' })
      .expect(201);

    await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-07-10', hours: 2, type: 'REGULAR' })
      .expect(409);
  });

  it('a caller can only log overtime for themselves — the DTO has no employeeId field at all', async () => {
    const res = await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-07-13', hours: 1 })
      .expect(201);
    expect((res.body as OvertimeBody).employeeId).toBe(employeeId);

    // An attacker-supplied employeeId is rejected outright by the DTO's
    // whitelist, not silently dropped — confirms it can't be smuggled in.
    await request(app.getHttpServer())
      .post('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ date: '2026-07-13', hours: 1, employeeId: 'someone-else' })
      .expect(400);
  });

  it('EMPLOYEE only sees their own records', async () => {
    const res = await request(app.getHttpServer())
      .get('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const records = (res.body as { data: OvertimeBody[] }).data;
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((r) => r.employeeId === employeeId)).toBe(true);
  });

  it('list responses include the employee relation, not just the ID', async () => {
    const res = await request(app.getHttpServer())
      .get('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const [row] = (res.body as { data: OvertimeBody[] }).data;
    expect(row.employee?.id).toBe(employeeId);
  });

  it('EMPLOYEE gets 403 reviewing an overtime record', async () => {
    const list = await request(app.getHttpServer())
      .get('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const id = (list.body as { data: OvertimeBody[] }).data[0].id;

    await request(app.getHttpServer())
      .patch(`/overtime/${id}/review`)
      .set('Authorization', `Bearer ${otherEmployeeToken}`)
      .send({ status: 'APPROVED' })
      .expect(403);
  });

  it('HR approves; approvedById is stamped', async () => {
    const list = await request(app.getHttpServer())
      .get('/overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const id = (list.body as { data: OvertimeBody[] }).data[0].id;

    const res = await request(app.getHttpServer())
      .patch(`/overtime/${id}/review`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ status: 'APPROVED' })
      .expect(200);
    expect((res.body as OvertimeBody).status).toBe('APPROVED');

    await request(app.getHttpServer())
      .patch(`/overtime/${id}/review`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ status: 'REJECTED' })
      .expect(400);
  });

  describe("MANAGER scoping (?employeeId=self is My Attendance's overtime section)", () => {
    let managerOtId: string;
    let deptEmployeeOtId: string;

    beforeAll(async () => {
      const managerOt = await request(app.getHttpServer())
        .post('/overtime')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ date: '2026-07-07', hours: 2, type: 'REGULAR' })
        .expect(201);
      managerOtId = (managerOt.body as OvertimeBody).id;

      const deptEmpOt = await request(app.getHttpServer())
        .post('/overtime')
        .set('Authorization', `Bearer ${deptEmployeeToken}`)
        .send({ date: '2026-07-07', hours: 3, type: 'REGULAR' })
        .expect(201);
      deptEmployeeOtId = (deptEmpOt.body as OvertimeBody).id;
    });

    it('with no employeeId filter, MANAGER sees the whole department (existing behavior, unchanged)', async () => {
      const res = await request(app.getHttpServer())
        .get('/overtime')
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      const ids = (res.body as { data: OvertimeBody[] }).data.map((o) => o.id);
      expect(ids).toContain(managerOtId);
      expect(ids).toContain(deptEmployeeOtId);
    });

    it("?employeeId=self scopes to only the manager's own records", async () => {
      const res = await request(app.getHttpServer())
        .get('/overtime')
        .query({ employeeId: managerId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      const records = (res.body as { data: OvertimeBody[] }).data;
      expect(records.every((o) => o.employeeId === managerId)).toBe(true);
      expect(records.some((o) => o.id === managerOtId)).toBe(true);
    });

    it('?employeeId=<dept member> narrows to just that member', async () => {
      const res = await request(app.getHttpServer())
        .get('/overtime')
        .query({ employeeId: deptEmployeeId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      const records = (res.body as { data: OvertimeBody[] }).data;
      expect(records.every((o) => o.employeeId === deptEmployeeId)).toBe(true);
      expect(records.some((o) => o.id === deptEmployeeOtId)).toBe(true);
    });

    it('?employeeId=<outside the department> is refused, not silently widened', async () => {
      await request(app.getHttpServer())
        .get('/overtime')
        .query({ employeeId: otherEmployeeId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(403);
    });
  });
  describe('Overtime Pay turned off (the OVERTIME_PAY salary component is inactive)', () => {
    let organizationId: string;
    const setOvertimePay = async (isActive: boolean) => {
      await prisma.salaryComponent.updateMany({
        where: { organizationId, code: 'OVERTIME_PAY' },
        data: { isActive },
      });
    };

    beforeAll(async () => {
      organizationId = (
        await prisma.user.findFirstOrThrow({ where: { id: employeeId } })
      ).organizationId;
    });
    afterAll(async () => {
      await setOvertimePay(true);
    });

    it('GET /overtime/status reports whether overtime is paid', async () => {
      const status = () =>
        request(app.getHttpServer())
          .get('/overtime/status')
          .set('Authorization', `Bearer ${employeeToken}`)
          .expect(200);
      expect((await status()).body).toMatchObject({ payEnabled: true });
      await setOvertimePay(false);
      expect((await status()).body).toMatchObject({ payEnabled: false });
    });

    it('refuses to log overtime, with a message that says why, and stores nothing', async () => {
      await setOvertimePay(false);
      const before = await prisma.overtimeRecord.count({
        where: { organizationId },
      });
      const res = await request(app.getHttpServer())
        .post('/overtime')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ date: '2026-07-20', hours: 2, type: 'REGULAR' })
        .expect(400);
      expect(JSON.stringify(res.body)).toMatch(/Overtime Pay is turned off/);
      expect(
        await prisma.overtimeRecord.count({ where: { organizationId } }),
      ).toBe(before);
    });

    it('logging works again once the component is turned back on', async () => {
      await setOvertimePay(true);
      await request(app.getHttpServer())
        .post('/overtime')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ date: '2026-07-21', hours: 1, type: 'REGULAR' })
        .expect(201);
    });
  });

  it('rechecks pending punch overtime against a raised minimum, leaving logged and reviewed requests', async () => {
    const { organizationId } = await prisma.user.findFirstOrThrow({ where: { id: employeeId } });
    // Shift end is read from the org default; leaving 20:00 IST is past any default 18:00-19:00 end.
    const day = async (date: string, outTime: string, source: 'IMPORT' | 'SELF', status: 'PENDING' | 'APPROVED') => {
      await prisma.attendance.create({
        data: {
          organizationId, employeeId, date, status: 'PRESENT', workDurationMinutes: 600,
          inTime: new Date(`${date}T09:00:00+05:30`), outTime: new Date(`${date}T${outTime}:00+05:30`),
        },
      });
      return prisma.overtimeRecord.create({
        data: { organizationId, employeeId, date, hours: 0.5, type: 'REGULAR', rateMultiplier: 2, source, status },
      });
    };
    const short = await day('2026-08-03', '18:30', 'IMPORT', 'PENDING');
    const long = await day('2026-08-04', '22:00', 'IMPORT', 'PENDING');
    const own = await day('2026-08-05', '18:30', 'SELF', 'PENDING');
    const reviewed = await day('2026-08-06', '18:30', 'IMPORT', 'APPROVED');
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ orgPayrollAttendancePrefs: { overtimePolicy: { creationMode: 'BOTH', minMinutes: 60 } } })
      .expect(200);

    await request(app.getHttpServer())
      .post('/attendance/recheck-overtime')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(403);
    const res = await request(app.getHttpServer())
      .post('/attendance/recheck-overtime')
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(201);
    expect(res.body).toEqual({ removed: 1, updated: 1 });
    const left = await prisma.overtimeRecord.findMany({ where: { id: { in: [short.id, long.id, own.id, reviewed.id] } } });
    expect(left.map((r) => r.id).sort()).toEqual([long.id, own.id, reviewed.id].sort());
    expect(Number(left.find((r) => r.id === long.id)!.hours)).toBeGreaterThan(1);
    await prisma.overtimeRecord.deleteMany({ where: { organizationId, date: { startsWith: '2026-08' } } });
    await prisma.attendance.deleteMany({ where: { organizationId, date: { startsWith: '2026-08' } } });
  });

  describe('calendar and punch rules', () => {
    const log = (token: string, body: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post('/overtime')
        .set('Authorization', `Bearer ${token}`)
        .send(body);

    it('refuses weekend or holiday rate on an ordinary weekday', async () => {
      const res = await log(employeeToken, {
        date: '2026-07-08',
        hours: 1,
        type: 'WEEKEND',
      }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/regular overtime, not weekend/);
      await log(employeeToken, {
        date: '2026-07-08',
        hours: 1,
        type: 'HOLIDAY',
      }).expect(400);
    });

    it('refuses regular overtime on a weekly off (Sunday)', async () => {
      await prisma.attendance.create({
        data: {
          organizationId: (
            await prisma.user.findFirstOrThrow({
              where: { id: otherEmployeeId },
            })
          ).organizationId,
          employeeId: otherEmployeeId,
          date: '2026-07-12',
          status: 'PRESENT',
          workDurationMinutes: 600,
        },
      });
      const res = await log(otherEmployeeToken, {
        date: '2026-07-12',
        hours: 1,
        type: 'REGULAR',
      }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/weekend overtime/);
    });

    it('refuses a future date', async () => {
      const res = await log(employeeToken, {
        date: '2099-01-05',
        hours: 1,
        type: 'REGULAR',
      }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/not happened yet/);
    });

    it('refuses overtime on a day with no punches, and hours beyond the time worked', async () => {
      const none = await log(employeeToken, {
        date: '2026-07-14',
        hours: 1,
        type: 'REGULAR',
      }).expect(400);
      expect(JSON.stringify(none.body)).toMatch(/regularized/);
      const tooMany = await log(employeeToken, {
        date: '2026-07-09',
        hours: 11,
        type: 'REGULAR',
      }).expect(400);
      expect(JSON.stringify(tooMany.body)).toMatch(/Only 10 hour/);
      await log(employeeToken, {
        date: '2026-07-09',
        hours: 10,
        type: 'REGULAR',
      }).expect(201);
    });
  });
});
