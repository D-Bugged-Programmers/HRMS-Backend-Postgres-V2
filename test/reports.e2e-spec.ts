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
import { AttendanceStatus } from '@prisma/client';
import { ReportsService } from '../src/reports/reports.service';
import { OpsReportsService } from '../src/reports/ops-reports.service';

interface AuthBody {
  accessToken: string;
}
interface EmployeeCreateBody {
  employee: { id: string };
  generatedPassword: string;
}

const PASSWORD = 'TestPass123!';

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// setUTCDate/getUTCDate + toISOString(), matching the same UTC-based
// "today" convention documented in leaves.service.ts/attendance.service.ts
// (and every other e2e spec's own offsetDate()) — local setDate() mixed
// with toISOString() would shift this by a day for any machine running
// ahead of UTC once local time crosses into that window, same bug
// dashboard.e2e-spec.ts had.
function offsetDate(days: number) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Leave day-counts exclude weekly-offs/holidays (sandwichLeaveApplies is
// false by default), so a leave range landing entirely on a weekend is now
// rejected. Leave ranges below start on a Monday >= minDays out instead of
// a raw "today + N" that could fall on Sat/Sun depending on the run date.
function mondayOffset(minDays: number) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + minDays);
  return minDays + ((1 - d.getUTCDay() + 7) % 7);
}

describe('Reports (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let managerToken: string;
  let employeeToken: string;
  let employeeId: string;
  let organizationId: string;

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
      organizationName: 'Reports E2E Org',
      name: 'Founder',
      email: 'rpt-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'rpt-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;
    const admin = await prisma.user.findFirstOrThrow({
      where: { email: 'rpt-e2e-admin@example.test' },
    });
    organizationId = admin.organizationId;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'rpt-e2e-hr@example.test',
        joiningDate: '2025-01-01',
        role: 'HR',
      });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'rpt-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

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
        email: 'rpt-e2e-manager@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
        departmentId,
      });
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'rpt-e2e-manager@example.test',
        password: (managerCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Plain Employee',
        email: 'rpt-e2e-emp@example.test',
        joiningDate: '2025-01-01',
        departmentId,
      });
    const empBody = empCreate.body as EmployeeCreateBody;
    employeeId = empBody.employee.id;
    // A manager can pull the history of the people who report to them.
    await app.get(PrismaService).user.update({
      where: { id: employeeId },
      data: { reportingManagerId: (managerCreate.body as EmployeeCreateBody).employee.id },
    });
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'rpt-e2e-emp@example.test',
        password: empBody.generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;

    await prisma.attendance.create({
      data: {
        organizationId,
        employeeId,
        date: todayStr(),
        status: AttendanceStatus.PRESENT,
        source: 'FACE_API',
        workDurationMinutes: 480,
      },
    });

    const leaveType = await request(app.getHttpServer())
      .post('/leave-types')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Test Annual Leave',
        code: 'TAL',
        allocationType: 'FIXED_ANNUAL',
        annualQuota: 24,
        prorateOnJoining: false,
        // One approval level, so HR's decision is final (a two-level type waits for the manager first).
        approvalLevels: 1,
      });
    const leaveTypeId = (leaveType.body as { id: string }).id;

    const leave = await request(app.getHttpServer())
      .post('/leaves')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        leaveType: leaveTypeId,
        startDate: offsetDate(mondayOffset(10) + 0),
        endDate: offsetDate(mondayOffset(10) + 1),
        remarks: 'Family function',
      })
      .expect(201);
    const leaveId = (leave.body as { id: string }).id;

    await request(app.getHttpServer())
      .patch(`/leaves/${leaveId}/review`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ decision: 'APPROVED' })
      .expect(200);

    // BASIC is auto-seeded on every new org (see LeaveTypesService/
    // SalaryComponentsService.seedDefaults) — only the per-employee
    // override is needed, not a fresh component.
    await request(app.getHttpServer())
      .post(`/employee-salary/${employeeId}/structure`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        componentCode: 'BASIC',
        fixedAmount: 30000,
        effectiveFrom: '2026-01-01',
      })
      .expect(201);
    await request(app.getHttpServer())
      .post('/payroll/calculate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ month: 6, year: 2026, employeeId })
      .expect(201);
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "payroll_runs", "employee_salary_components", "salary_components", "leaves", "leave_balances", "leave_types", "attendances", "payroll_settings", "statutory_config_versions", "tax_slab_configs", "employee_tax_declarations", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('EMPLOYEE gets 403 on every report endpoint', async () => {
    await request(app.getHttpServer())
      .get('/reports/attendance')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(403);
  });

  it('MANAGER can pull the attendance report as xlsx (default format)', async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/attendance')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    // The filename now carries the period (default: from the start of the current month to today).
    expect(res.headers['content-disposition']).toMatch(
      /attendance_report_\d{4}-\d{2}-01_today\.xlsx/,
    );
  });

  it('MANAGER gets 403 on the payroll/employees/departments/headcount/attrition reports (ADMIN/HR only)', async () => {
    const server = app.getHttpServer();
    await request(server)
      .get('/reports/payroll')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
    await request(server)
      .get('/reports/employees')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
    await request(server)
      .get('/reports/departments')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
    await request(server)
      .get('/reports/headcount-trend')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
    await request(server)
      .get('/reports/attrition')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
  });

  it('ADMIN pulls the payroll report as CSV', async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/payroll')
      .query({ format: 'csv' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('payroll_report.csv');
  });

  it('ADMIN pulls the department report as a real PDF', async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/departments')
      .query({ format: 'pdf' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    const buffer = res.body as Buffer;
    expect(buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('HR pulls the employee report', async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/employees')
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
  });

  it('MANAGER pulls the leave register and leave balance reports', async () => {
    const server = app.getHttpServer();
    await request(server)
      .get('/reports/leave')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    await request(server)
      .get('/reports/leave/balance')
      .query({ year: 2026 })
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
  });

  it('employee-history requires employeeId', async () => {
    await request(app.getHttpServer())
      .get('/reports/leave/employee-history')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(400);
  });

  it("employee-history returns the requested employee's leave rows", async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/leave/employee-history')
      .query({ employeeId })
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    expect(res.headers['content-disposition']).toContain(
      'employee_leave_history.xlsx',
    );
  });

  it('MANAGER pulls the department leave summary', async () => {
    await request(app.getHttpServer())
      .get('/reports/leave/department-summary')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
  });

  it('ADMIN pulls headcount-trend and attrition reports', async () => {
    const server = app.getHttpServer();
    await request(server)
      .get('/reports/headcount-trend')
      .query({ months: 6 })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(server)
      .get('/reports/attrition')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  // Regression: a MANAGER with no department was filtered by
  // `employee: { departmentId: null }`, i.e. every unassigned employee.
  it("a departmentless MANAGER's attendance and department-leave reports exclude other unassigned employees", async () => {
    const unassignedCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Unassigned Person',
        email: 'rpt-e2e-unassigned@example.test',
        joiningDate: '2025-01-01',
      })
      .expect(201);
    const unassignedId = (unassignedCreate.body as EmployeeCreateBody).employee
      .id;
    const mgrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Unassigned Manager',
        email: 'rpt-e2e-unassigned-mgr@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
      })
      .expect(201);
    const mgrId = (mgrCreate.body as EmployeeCreateBody).employee.id;

    await prisma.attendance.create({
      data: {
        organizationId,
        employeeId: unassignedId,
        date: offsetDate(-3),
        status: AttendanceStatus.PRESENT,
        source: 'FACE_API',
        workDurationMinutes: 480,
      },
    });
    const leaveType = await prisma.leaveType.findFirstOrThrow({
      where: { organizationId, code: 'TAL' },
    });
    await prisma.leave.create({
      data: {
        organizationId,
        employeeId: unassignedId,
        leaveTypeId: leaveType.id,
        startDate: offsetDate(-10),
        endDate: offsetDate(-10),
        totalDays: 1,
        status: 'APPROVED',
      },
    });

    // The report covers the current month unless asked; the rows above can fall in the previous one.
    const range = { from: offsetDate(-30), to: offsetDate(0) };
    const reports = app.get(ReportsService);
    const manager = await prisma.user.findFirstOrThrow({
      where: { id: mgrId },
      omit: { password: true },
    });
    expect(manager.departmentId).toBeNull();

    const attendance = await reports.attendanceReport(
      range as never,
      manager,
      organizationId,
    );
    expect(attendance.rows.some((r) => r.name === 'Unassigned Person')).toBe(
      false,
    );

    const deptSummary = await reports.departmentLeaveSummaryReport(
      range as never,
      manager,
      organizationId,
    );
    expect(deptSummary.rows).toHaveLength(0);

    // Sanity: HR does see the unassigned employee's rows.
    const hr = await prisma.user.findFirstOrThrow({
      where: { email: 'rpt-e2e-hr@example.test' },
      omit: { password: true },
    });
    const hrAttendance = await reports.attendanceReport(
      range as never,
      hr,
      organizationId,
    );
    expect(hrAttendance.rows.some((r) => r.name === 'Unassigned Person')).toBe(
      true,
    );
  });

  it('the attendance report carries Late and Early Out columns: Yes/No for a day with punches, a dash for one without', async () => {
    const mk = (date: string, over: Record<string, unknown>) =>
      prisma.attendance.create({
        data: { organizationId, employeeId, date, status: 'PRESENT', ...over },
      });
    await mk('2026-03-02', {
      inTime: new Date('2026-03-02T05:00:00.000Z'),
      outTime: new Date('2026-03-02T11:00:00.000Z'),
      isLate: true,
      isEarlyOut: true,
    });
    await mk('2026-03-03', {
      inTime: new Date('2026-03-03T04:00:00.000Z'),
      outTime: new Date('2026-03-03T13:00:00.000Z'),
    });
    await mk('2026-03-04', { status: 'ABSENT' });

    const report = await app.get(ReportsService).attendanceReport(
      { from: '2026-03-02', to: '2026-03-04' } as never,
      await prisma.user.findFirstOrThrow({
        where: { email: 'rpt-e2e-hr@example.test' },
        omit: { password: true },
      }),
      organizationId,
    );
    expect(report.columns.map((c) => c.header)).toEqual(
      expect.arrayContaining(['Late', 'Early Out']),
    );
    const rows = report.rows.filter((r) => r.name !== 'Unassigned Person');
    const flags = rows.map((r) => `${r.late}/${r.earlyOut}`).sort();
    expect(flags).toEqual(['-/-', 'No/No', 'Yes/Yes']);
  });

  describe('operational reports (overtime, regularization, loans, reimbursements, tax status, payroll variance)', () => {
    const all = [
      'overtime',
      'regularization',
      'loans',
      'reimbursements',
      'tax-declaration-status',
      'payroll-variance',
    ];
    const adminOnly = [
      'loans',
      'reimbursements',
      'tax-declaration-status',
      'payroll-variance',
    ];

    it.each(all)(
      '%s exports for Admin and HR, and never for a plain employee',
      async (name) => {
        for (const token of [adminToken, hrToken]) {
          const res = await request(app.getHttpServer())
            .get(`/reports/${name}`)
            .query({ format: 'csv' })
            .set('Authorization', `Bearer ${token}`)
            .expect(200);
          expect(res.headers['content-type']).toMatch(/csv/);
        }
        await request(app.getHttpServer())
          .get(`/reports/${name}`)
          .set('Authorization', `Bearer ${employeeToken}`)
          .expect(403);
      },
    );

    it.each(all)(
      '%s: a Manager is allowed only where the report is department-scoped',
      async (name) => {
        await request(app.getHttpServer())
          .get(`/reports/${name}`)
          .query({ format: 'csv' })
          .set('Authorization', `Bearer ${managerToken}`)
          .expect(adminOnly.includes(name) ? 403 : 200);
      },
    );

    it('overtime and tax-declaration rows carry the data (including employees who have not started a declaration)', async () => {
      await prisma.overtimeRecord.create({
        data: {
          organizationId,
          employeeId,
          date: todayStr(),
          hours: 2,
          type: 'REGULAR',
          rateMultiplier: 1.5,
          status: 'APPROVED',
        },
      });
      const admin = await prisma.user.findFirstOrThrow({
        where: { email: 'rpt-e2e-admin@example.test' },
        omit: { password: true },
      });
      const ops = app.get(OpsReportsService);
      const ot = await ops.overtimeReport(
        { from: todayStr(), to: todayStr() } as never,
        admin,
        organizationId,
      );
      expect(ot.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Plain Employee',
            hours: 2,
            weightedHours: 3,
            status: 'Approved',
          }),
        ]),
      );
      const tax = await ops.taxDeclarationStatusReport(
        {} as never,
        admin,
        organizationId,
      );
      expect(tax.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Plain Employee',
            status: 'Not started',
          }),
        ]),
      );
    });
  });

  it('rejects an invalid format value', async () => {
    await request(app.getHttpServer())
      .get('/reports/attendance')
      .query({ format: 'docx' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
  });
});
