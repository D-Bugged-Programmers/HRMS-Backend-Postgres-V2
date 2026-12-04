import * as path from 'path';
import { compareEmployeeId } from '../src/common/employee-order';
import { todayInOrgTz } from '../src/common/org-date';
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
interface LeaveTypeBody {
  id: string;
  code: string;
}
interface GridResponse {
  employees: { id: string; name: string; employeeId: string }[];
  days: { day: number; dow: number; holidayName?: string }[];
  cells: Record<string, Record<number, string>>;
  hours: Record<string, Record<number, number>>;
}
interface BalanceEntry {
  employeeId: string;
  name: string;
  leaveBalances: {
    leaveTypeCode: string;
    leaveTypeName: string;
    credited: number;
    availed: number;
    closing: number;
  }[];
  compOffAvailable: number;
  wfhDaysUsed: number;
  leaveTakenInPeriod?: { leaveTypeCode: string; days: number }[];
}
interface LeaveBalanceResponse {
  balances: {
    id: string;
    leaveTypeId: string;
    credited: number;
    availed: number;
    closing: number;
    leaveType: { id: string; name: string; code: string };
  }[];
  compOffAvailable: number;
}

const PASSWORD = 'TestPass123!';
const YEAR = 2026;
const MONTH = 8; // August — safely in the past relative to "today" (2026-09-02)

describe('Leave Tracker (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let managerToken: string;
  let managerId: string;
  let departmentId: string;
  let empAId: string;
  let empBId: string;
  let lateJoinerId: string;
  let outsideEmployeeId: string;
  let otherDepartmentId: string;
  let talLeaveTypeId: string;
  let compOffLeaveTypeId: string;

  function d(day: number): string {
    return `${YEAR}-${String(MONTH).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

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
      organizationName: 'Leave Tracker E2E Org',
      name: 'Founder',
      email: 'leavetracker-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'leavetracker-e2e-admin@example.test',
        password: PASSWORD,
      });
    adminToken = (adminLogin.body as AuthBody).accessToken;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'leavetracker-e2e-hr@example.test',
        role: 'HR',
      });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'leavetracker-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    const dept = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Engineering', code: 'ENG' });
    departmentId = (dept.body as { id: string }).id;

    const otherDept = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Sales', code: 'SLS' });
    otherDepartmentId = (otherDept.body as { id: string }).id;

    const managerCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Eng Manager',
        email: 'leavetracker-e2e-manager@example.test',
        // Joined before the fixture month, so they are on the grid (people appear from their joining date).
        joiningDate: '2020-01-01',
        role: 'MANAGER',
        departmentId,
      });
    managerId = (managerCreate.body as EmployeeCreateBody).employee.id;
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'leavetracker-e2e-manager@example.test',
        password: (managerCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const empACreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Employee A',
        email: 'leavetracker-e2e-empa@example.test',
        departmentId,
        // Well before MONTH/YEAR below — a default (today's) joiningDate
        // would fall after the whole fixture month and suppress every
        // ABSENT backfill assertion this file makes.
        joiningDate: '2020-01-01',
      });
    empAId = (empACreate.body as EmployeeCreateBody).employee.id;

    const lateJoinerCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Late Joiner',
        email: 'leavetracker-e2e-latejoiner@example.test',
        departmentId,
        joiningDate: d(12), // mid-fixture-month — see the dedicated grid test.
      });
    lateJoinerId = (lateJoinerCreate.body as EmployeeCreateBody).employee.id;

    const empBCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Employee B',
        email: 'leavetracker-e2e-empb@example.test',
        // Joined before the fixture month, so they are on the grid (people appear from their joining date).
        joiningDate: '2020-01-01',
        departmentId,
      });
    empBId = (empBCreate.body as EmployeeCreateBody).employee.id;

    const outsideCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Outside Employee',
        email: 'leavetracker-e2e-outside@example.test',
        // Joined before the fixture month, so they are on the grid (people appear from their joining date).
        joiningDate: '2020-01-01',
        departmentId: otherDepartmentId,
      });
    outsideEmployeeId = (outsideCreate.body as EmployeeCreateBody).employee.id;

    const talType = await request(app.getHttpServer())
      .post('/leave-types')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Test Annual Leave',
        code: 'TAL',
        allocationType: 'FIXED_ANNUAL',
        annualQuota: 24,
        prorateOnJoining: false,
      });
    talLeaveTypeId = (talType.body as LeaveTypeBody).id;

    const leaveTypesList = await request(app.getHttpServer())
      .get('/leave-types')
      .set('Authorization', `Bearer ${adminToken}`);
    compOffLeaveTypeId = (
      leaveTypesList.body as { data: LeaveTypeBody[] }
    ).data.find((t) => t.code === 'COMPOFF')!.id;

    // Seed a Holiday for Aug 8.
    await prisma.holiday.create({
      data: {
        organizationId: (
          await prisma.user.findFirstOrThrow({
            where: { id: empAId },
          })
        ).organizationId,
        name: 'Test Holiday',
        date: d(8),
        year: YEAR,
        departmentId: null,
      },
    });

    const organizationId = (
      await prisma.user.findFirstOrThrow({ where: { id: empAId } })
    ).organizationId;

    // Seed the Leave rows the comp-off/regular-leave Attendance cells key
    // off (a Leave.APPROVED row covering the date, joined to LeaveType).
    await prisma.leave.create({
      data: {
        organizationId,
        employeeId: empAId,
        leaveTypeId: talLeaveTypeId,
        startDate: d(6),
        endDate: d(6),
        isHalfDay: true,
        totalDays: 0.5,
        status: 'APPROVED',
      },
    });
    await prisma.leave.create({
      data: {
        organizationId,
        employeeId: empAId,
        leaveTypeId: compOffLeaveTypeId,
        startDate: d(7),
        endDate: d(7),
        totalDays: 1,
        status: 'APPROVED',
      },
    });
    await prisma.leave.create({
      data: {
        organizationId,
        employeeId: empAId,
        leaveTypeId: talLeaveTypeId,
        startDate: d(10),
        endDate: d(10),
        totalDays: 1,
        status: 'APPROVED',
      },
    });

    // Seed the Attendance grid: present, absent, WFH, half-day-with-
    // comp-off-leave, half-day-with-regular-leave (here full-day ON_LEAVE
    // with regular leave), holiday, weekly-off.
    await prisma.attendance.createMany({
      data: [
        {
          organizationId,
          employeeId: empAId,
          date: d(3),
          status: 'PRESENT',
          workArrangement: 'OFFICE',
          workDurationMinutes: 495, // 8.25h — see the `hours` map assertion.
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(4),
          status: 'ABSENT',
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(5),
          status: 'PRESENT',
          workArrangement: 'WFH',
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(6),
          status: 'HALF_DAY',
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(7),
          status: 'ON_LEAVE',
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(8),
          status: 'HOLIDAY',
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(9),
          status: 'WEEKLY_OFF',
        },
        {
          organizationId,
          employeeId: empAId,
          date: d(10),
          status: 'ON_LEAVE',
        },
        // Outside-department employee — must never show up in a MANAGER's
        // scoped grid.
        {
          organizationId,
          employeeId: outsideEmployeeId,
          date: d(3),
          status: 'PRESENT',
        },
      ],
    });
    // A manager acts only for the people who report to them, so the department's team reports to its manager here.
    for (const m of await prisma.user.findMany({ where: { role: 'MANAGER', departmentId: { not: null } } })) {
      await prisma.user.updateMany({ where: { organizationId: m.organizationId, departmentId: m.departmentId, role: 'EMPLOYEE', reportingManagerId: null }, data: { reportingManagerId: m.id } });
    }
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "attendances", "leaves", "leave_balances", "leave_types", "holidays", "comp_offs", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  describe('GET /leave-tracker/grid', () => {
    it('derives the correct cell code for every seeded case (ADMIN, org-wide)', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: MONTH, year: YEAR })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const body = res.body as GridResponse;

      const cells = body.cells[empAId];
      expect(cells[3]).toBe('PRESENT');
      // 495 minutes worked on day 3 -> 8.25h (hours are kept to 2 decimals).
      expect(body.hours[empAId]?.[3]).toBe(8.25);
      // No work duration recorded for day 5 (WFH) — omitted, not 0.
      expect(body.hours[empAId]?.[5]).toBeUndefined();
      expect(cells[4]).toBe('ABSENT');
      expect(cells[5]).toBe('WFH');
      expect(cells[6]).toBe('HALF_DAY');
      expect(cells[7]).toBe('COMP_OFF');
      expect(cells[8]).toBe('HOLIDAY');
      expect(cells[9]).toBe('WEEKLY_OFF');
      expect(cells[10]).toBe('ON_LEAVE');

      // No Attendance row exists for day 11 — a past weekday with nothing
      // recorded is backfilled to ABSENT, not left blank.
      expect(cells[11]).toBe('ABSENT');

      // Day 15 (a Saturday) also has no Attendance row, but it's a weekly off
      // — shown as Weekly Off from the shift, never backfilled to ABSENT.
      expect(cells[15]).toBe('WEEKLY_OFF');

      const day8 = body.days.find((day) => day.day === 8);
      expect(day8?.holidayName).toBe('Test Holiday');

      // Default order: employee ID ascending (natural), name as tiebreak.
      const codes = body.employees.map((e) => e.employeeId);
      expect(codes).toEqual([...codes].sort(compareEmployeeId));

      expect(body.employees.some((e) => e.id === empAId)).toBe(true);
      expect(body.employees.some((e) => e.id === outsideEmployeeId)).toBe(true);
    });

    it('MANAGER is scoped to only their own department, even with no departmentId param', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: MONTH, year: YEAR })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      const body = res.body as GridResponse;
      const ids = body.employees.map((e) => e.id);
      expect(ids).toContain(empAId);
      expect(ids).toContain(empBId);
      // The manager themself is also in their own department.
      expect(ids).toContain(managerId);
      expect(ids).not.toContain(outsideEmployeeId);
    });

    it('MANAGER passing a departmentId that is not their own gets nobody (a filter narrows, never widens)', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: MONTH, year: YEAR, departmentId: otherDepartmentId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      expect((res.body as GridResponse).employees).toEqual([]);
    });

    it("MANAGER passing their own departmentId is accepted (doesn't widen or narrow)", async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: MONTH, year: YEAR, departmentId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      const ids = (res.body as GridResponse).employees.map((e) => e.id);
      expect(ids).toContain(empAId);
    });

    it('ADMIN can narrow the org-wide grid to one department', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: MONTH, year: YEAR, departmentId: otherDepartmentId })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const ids = (res.body as GridResponse).employees.map((e) => e.id);
      expect(ids).toContain(outsideEmployeeId);
      expect(ids).not.toContain(empAId);
    });

    it('never backfills ABSENT onto today or a future day', async () => {
      // The grid resolves "today" via the org's configured timezone
      // (default Asia/Kolkata for a newly-registered org — see
      // src/common/org-date.ts), which can disagree with the UTC calendar
      // day near the org's own day boundary — so this must match the
      // service's own definition of "today" rather than `now.getUTCDate()`.
      const [todayYear, todayMonth, todayDay] = todayInOrgTz('Asia/Kolkata')
        .split('-')
        .map(Number);
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: todayMonth, year: todayYear })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const cells = (res.body as GridResponse).cells[empAId] ?? {};
      // No Attendance rows exist for empA in the current month at all — if
      // today/future backfilling ever leaked in, this would start failing. (A weekly off is shown as Weekly Off even
      // ahead of time, so only Absent is ruled out.)
      expect(cells[todayDay]).not.toBe('ABSENT');
      const lastDay = new Date(Date.UTC(todayYear, todayMonth, 0)).getUTCDate();
      if (lastDay > todayDay) {
        expect(cells[lastDay]).not.toBe('ABSENT');
      }
    });

    it("never backfills ABSENT before an employee's own joining date", async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/grid')
        .query({ month: MONTH, year: YEAR })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const cells = (res.body as GridResponse).cells[lateJoinerId] ?? {};
      // Late Joiner's joiningDate is Aug 12 — day 11 (a Tuesday, before
      // they joined) must stay blank, day 13 (a Thursday, after) with no
      // Attendance row backfills to ABSENT same as any other employee's.
      expect(cells[11]).toBeUndefined();
      expect(cells[13]).toBe('ABSENT');
    });

    it('shows an employee only from their joining date: not listed before it, and no data on days before it', async () => {
      const lateJoiner = await prisma.user.findFirstOrThrow({
        where: { id: lateJoinerId },
      });
      // A stray record dated before they joined (an import or manual entry).
      await prisma.attendance.create({
        data: {
          organizationId: lateJoiner.organizationId,
          employeeId: lateJoinerId,
          date: `${YEAR}-08-05`,
          status: 'PRESENT',
          source: 'FACE_API',
          workDurationMinutes: 480,
        },
      });
      const grid = async (month: number) =>
        (
          await request(app.getHttpServer())
            .get('/leave-tracker/grid')
            .query({ month, year: YEAR })
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(200)
        ).body as GridResponse;
      const july = await grid(MONTH - 1);
      expect(july.employees.map((e) => e.id)).not.toContain(lateJoinerId);
      const august = await grid(MONTH);
      expect(august.employees.map((e) => e.id)).toContain(lateJoinerId);
      expect(august.cells[lateJoinerId]?.[5]).toBeUndefined();
      expect(august.hours[lateJoinerId]?.[5]).toBeUndefined();

      // The Attendance Records list leaves the same stray row out.
      const list = await request(app.getHttpServer())
        .get('/attendance')
        .query({
          employeeId: lateJoinerId,
          from: `${YEAR}-08-01`,
          to: `${YEAR}-08-31`,
          limit: 100,
        })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const dates = (list.body as { data: { date: string }[] }).data.map(
        (r) => r.date,
      );
      expect(dates).not.toContain(`${YEAR}-08-05`);
      expect(dates.every((d) => d >= `${YEAR}-08-12`)).toBe(true);

      // The Attendance report export and the custom report builder follow the same rule.
      const report = await request(app.getHttpServer())
        .get('/reports/attendance')
        .query({ format: 'csv', from: `${YEAR}-08-01`, to: `${YEAR}-08-31` })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const lateJoinerLines = report.text
        .split('\n')
        .filter((l) => l.includes('Late Joiner'));
      expect(lateJoinerLines.some((l) => l.includes('05-08-2026'))).toBe(false);
      const custom = await request(app.getHttpServer())
        .get('/reports/custom')
        .query({
          source: 'attendance',
          format: 'json',
          from: `${YEAR}-08-01`,
          to: `${YEAR}-08-31`,
        })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const customDates = (
        custom.body as { rows: { employeeName: string; date: string }[] }
      ).rows
        .filter((r) => r.employeeName === 'Late Joiner')
        .map((r) => r.date);
      expect(customDates).not.toContain('05-08-2026');
    });
  });

  describe('reference (past-dated) holidays', () => {
    it('count as holidays: the grid shows them, and Absent rows on them become Holiday - except where payroll is locked', async () => {
      const emp = await prisma.user.findFirstOrThrow({ where: { id: empAId } });
      const date = `${YEAR}-07-01`; // a Wednesday, and no fixture data in July
      await prisma.holiday.create({
        data: {
          organizationId: emp.organizationId,
          name: 'Reference Day',
          date,
          year: YEAR,
          isActive: false,
          isReference: true,
        },
      });
      const row = (employeeId: string) => ({
        organizationId: emp.organizationId,
        employeeId,
        date,
        status: 'ABSENT' as const,
        source: 'EXCEL_IMPORT' as const,
      });
      await prisma.attendance.create({ data: row(empAId) });
      await prisma.attendance.create({ data: row(empBId) });
      await prisma.payrollRun.create({
        data: {
          organizationId: emp.organizationId,
          employeeId: empBId,
          month: 7,
          year: YEAR,
          status: 'LOCKED',
        },
      });

      const before = (
        await request(app.getHttpServer())
          .get('/leave-tracker/grid')
          .query({ month: 7, year: YEAR })
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200)
      ).body as GridResponse;
      // The holiday is on the grid's calendar even before any repair.
      expect(before.days.find((d) => d.day === 1)?.holidayName).toBe(
        'Reference Day',
      );

      const fixed = await request(app.getHttpServer())
        .post('/attendance/apply-reference-holidays')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(201);
      expect(fixed.body).toMatchObject({ updated: 1, skippedLocked: 1 });
      const rows = await prisma.attendance.findMany({
        where: { date, employeeId: { in: [empAId, empBId] } },
      });
      expect(rows.find((r) => r.employeeId === empAId)?.status).toBe('HOLIDAY');
      expect(rows.find((r) => r.employeeId === empBId)?.status).toBe('ABSENT'); // locked month untouched

      // A deactivated (non-reference) holiday still never counts.
      await prisma.holiday.create({
        data: {
          organizationId: emp.organizationId,
          name: 'Switched off',
          date: `${YEAR}-07-02`,
          year: YEAR,
          isActive: false,
        },
      });
      const after = (
        await request(app.getHttpServer())
          .get('/leave-tracker/grid')
          .query({ month: 7, year: YEAR })
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200)
      ).body as GridResponse;
      expect(after.days.find((d) => d.day === 2)?.holidayName).toBeUndefined();
      expect(after.cells[empAId]?.[1]).toBe('HOLIDAY');
    });
  });

  describe('the employee attendance list (what the mobile app and web calendar read)', () => {
    it('shows a holiday still to come for one person, and only that - not other future days', async () => {
      const emp = await prisma.user.findFirstOrThrow({ where: { id: empAId } });
      const ymd = (days: number) => {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().slice(0, 10);
      };
      await prisma.holiday.create({
        data: {
          organizationId: emp.organizationId,
          name: 'Upcoming Test Day',
          date: ymd(5),
          year: Number(ymd(5).slice(0, 4)),
        },
      });
      const list = async (employeeId?: string) =>
        (
          await request(app.getHttpServer())
            .get('/attendance')
            .query({
              ...(employeeId && { employeeId }),
              from: ymd(0),
              to: ymd(10),
              limit: 200,
            })
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(200)
        ).body as {
          data: { date: string; status: string; employeeId: string }[];
        };
      const one = (await list(empAId)).data.filter((r) => r.date >= ymd(0));
      expect(one.map((r) => [r.date, r.status])).toEqual([[ymd(5), 'HOLIDAY']]);
      // A table of many people is not filled with upcoming holiday rows.
      const many = (await list()).data.filter((r) => r.date > ymd(0));
      expect(many).toHaveLength(0);
    });
  });

  describe('the grid follows the holiday calendar', () => {
    it('marks company, department-only and (not) optional holidays per employee, with no attendance rows needed', async () => {
      const emp = await prisma.user.findFirstOrThrow({ where: { id: empAId } });
      const org = emp.organizationId;
      const mk = (name: string, date: string, extra: object = {}) =>
        prisma.holiday.create({
          data: { organizationId: org, name, date, year: YEAR, ...extra },
        });
      await mk('Company Day', `${YEAR}-11-10`);
      await mk('Eng Only Day', `${YEAR}-11-11`, { departmentId });
      await mk('Optional Fest', `${YEAR}-11-12`, {
        isOptional: true,
        type: 'OPTIONAL',
      });

      const grid = (
        await request(app.getHttpServer())
          .get('/leave-tracker/grid')
          .query({ month: 11, year: YEAR })
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200)
      ).body as GridResponse;
      // Everyone on the company holiday; only Engineering on its own; nobody on the optional one.
      expect(grid.cells[empAId]?.[10]).toBe('HOLIDAY');
      expect(grid.cells[outsideEmployeeId]?.[10]).toBe('HOLIDAY');
      expect(grid.cells[empAId]?.[11]).toBe('HOLIDAY');
      expect(grid.cells[outsideEmployeeId]?.[11]).not.toBe('HOLIDAY');
      expect(grid.cells[empAId]?.[12]).not.toBe('HOLIDAY');
      // The column header names only what applies to everyone.
      expect(grid.days.find((d) => d.day === 10)?.holidayName).toBe(
        'Company Day',
      );
      expect(grid.days.find((d) => d.day === 11)?.holidayName).toBeUndefined();
      expect(grid.days.find((d) => d.day === 12)?.holidayName).toBeUndefined();
    });
  });

  describe('balances follow the joining date', () => {
    it('lists an employee only from the month they joined, and counts WFH days only from the joining date', async () => {
      const lj = await prisma.user.findFirstOrThrow({
        where: { id: lateJoinerId },
      });
      const wfh = (date: string) =>
        prisma.attendance.upsert({
          where: {
            organizationId_employeeId_date: {
              organizationId: lj.organizationId,
              employeeId: lateJoinerId,
              date,
            },
          },
          update: { workArrangement: 'WFH' },
          create: {
            organizationId: lj.organizationId,
            employeeId: lateJoinerId,
            date,
            status: 'PRESENT',
            source: 'FACE_API',
            workArrangement: 'WFH',
          },
        });
      await wfh(`${YEAR}-08-04`); // before the 12 Aug joining date
      await wfh(`${YEAR}-08-13`); // after it
      const get = async (period?: string) =>
        (
          await request(app.getHttpServer())
            .get('/leave-tracker/balances')
            .query({ year: YEAR, ...(period && { period }) })
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(200)
        ).body as { employeeId: string; name: string; wfhDaysUsed: number }[];
      const find = (rows: { name: string; wfhDaysUsed: number }[]) =>
        rows.find((r) => r.name === 'Late Joiner');
      expect(find(await get(`${YEAR}-08`))?.wfhDaysUsed).toBe(1);
      expect(find(await get(`${YEAR}-07`))).toBeUndefined(); // a month before they joined
      expect(find(await get())).toBeDefined(); // the whole year keeps everyone listed
    });
  });

  describe('pending requests in the balances', () => {
    it('keeps WFH waiting for approval out of "used", reports it as pending, and counts it once approved', async () => {
      const org = await prisma.user.findFirstOrThrow({ where: { id: empBId } });
      const day = `${YEAR}-09-09`;
      await prisma.attendance.upsert({
        where: {
          organizationId_employeeId_date: {
            organizationId: org.organizationId,
            employeeId: empBId,
            date: day,
          },
        },
        update: { workArrangement: 'WFH', workArrangementStatus: 'PENDING' },
        create: {
          organizationId: org.organizationId,
          employeeId: empBId,
          date: day,
          status: 'ABSENT',
          source: 'SYSTEM',
          workArrangement: 'WFH',
          workArrangementStatus: 'PENDING',
        },
      });
      type Row = {
        employeeId: string;
        wfhDaysUsed: number;
        wfhDaysPending: number;
      };
      const get = async () =>
        (
          (
            await request(app.getHttpServer())
              .get('/leave-tracker/balances')
              .query({ year: YEAR, period: `${YEAR}-09` })
              .set('Authorization', `Bearer ${adminToken}`)
              .expect(200)
          ).body as Row[]
        ).find((r) => r.employeeId === empBId)!;

      const waiting = await get();
      expect(waiting.wfhDaysUsed).toBe(0);
      expect(waiting.wfhDaysPending).toBe(1);

      await prisma.attendance.updateMany({
        where: { employeeId: empBId, date: day },
        data: { workArrangementStatus: 'APPROVED' },
      });
      const approved = await get();
      expect(approved.wfhDaysUsed).toBe(1);
      expect(approved.wfhDaysPending).toBe(0);

      await prisma.attendance.updateMany({
        where: { employeeId: empBId, date: day },
        data: { workArrangementStatus: 'REJECTED' },
      });
      const rejected = await get();
      expect(rejected.wfhDaysUsed).toBe(0);
      expect(rejected.wfhDaysPending).toBe(0);
    });

    it('reports comp-off waiting for approval (earned, and leave applied for) separately from what is available', async () => {
      const org = await prisma.user.findFirstOrThrow({ where: { id: empBId } });
      const earned = await prisma.compOff.create({
        data: {
          organizationId: org.organizationId,
          employeeId: empBId,
          earnedForDate: `${YEAR}-01-04`,
          reason: 'pending comp-off',
          daysEarned: 1,
          status: 'PENDING',
        },
      });
      type Row = {
        employeeId: string;
        compOffAvailable: number;
        compOffPendingRequests: number;
        compOffPendingLeave: number;
      };
      const get = async () =>
        (
          (
            await request(app.getHttpServer())
              .get('/leave-tracker/balances')
              .query({ year: YEAR })
              .set('Authorization', `Bearer ${adminToken}`)
              .expect(200)
          ).body as Row[]
        ).find((r) => r.employeeId === empBId)!;
      const before = await get();
      expect(before.compOffPendingRequests).toBe(1);
      // Not available until approved.
      expect(before.compOffAvailable).toBe(0);

      const leave = await prisma.leave.create({
        data: {
          organizationId: org.organizationId,
          employeeId: empBId,
          leaveTypeId: compOffLeaveTypeId,
          startDate: `${YEAR}-10-12`,
          endDate: `${YEAR}-10-12`,
          totalDays: 1,
          status: 'PENDING',
        },
      });
      expect((await get()).compOffPendingLeave).toBe(1);

      // The employee-facing comp-off balance reports the same waiting amounts.
      const empB = await prisma.user.findFirstOrThrow({
        where: { id: empBId },
      });
      const own = await request(app.getHttpServer())
        .get('/comp-offs/balance')
        .query({ employeeId: empBId })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(own.body).toMatchObject({
        pendingRequests: 1,
        pendingLeave: 1,
      });
      expect(empB.id).toBe(empBId);

      await prisma.leave.delete({ where: { id: leave.id } });
      await prisma.compOff.delete({ where: { id: earned.id } });
    });
  });

  describe('GET /leave-tracker/balances', () => {
    it("matches GET /leaves/balance's numbers for the same employee", async () => {
      const trackerRes = await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const trackerBalances = trackerRes.body as BalanceEntry[];
      const empAEntry = trackerBalances.find((e) => e.employeeId === empAId);
      expect(empAEntry).toBeDefined();

      const directRes = await request(app.getHttpServer())
        .get('/leaves/balance')
        .query({ employeeId: empAId, year: YEAR })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const direct = directRes.body as LeaveBalanceResponse;

      const directTal = direct.balances.find((b) => b.leaveType.code === 'TAL');
      const trackerTal = empAEntry!.leaveBalances.find(
        (b) => b.leaveTypeCode === 'TAL',
      );
      expect(trackerTal).toBeDefined();
      expect(trackerTal!.credited).toBe(directTal!.credited);
      expect(trackerTal!.availed).toBe(directTal!.availed);
      expect(trackerTal!.closing).toBe(directTal!.closing);
      expect(empAEntry!.compOffAvailable).toBe(direct.compOffAvailable);
      // "used / earned" for comp-off adds up to what is available.
      const ledger = empAEntry as unknown as {
        compOffEarned: number;
        compOffUsed: number;
        wfhAllowedPerMonth: number | null;
      };
      expect(ledger.compOffEarned - ledger.compOffUsed).toBeCloseTo(
        empAEntry!.compOffAvailable,
        2,
      );
      // Each leave type carries the colour level used on screen.
      for (const b of empAEntry!.leaveBalances as unknown as {
        level: string;
      }[]) {
        expect(['NONE', 'LOW', 'OK', 'NA']).toContain(b.level);
      }
      // No month asked for, so no per-month WFH allowance is reported.
      expect(ledger.wfhAllowedPerMonth).toBeNull();
    });

    it('counts WFH days from Attendance for the requested year', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const entry = (res.body as BalanceEntry[]).find(
        (e) => e.employeeId === empAId,
      );
      expect(entry?.wfhDaysUsed).toBe(1);
    });

    it('with a month, shows the leave taken and WFH days of that month only', async () => {
      const month = String(MONTH).padStart(2, '0');
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR, period: `${YEAR}-${month}` })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const entry = (res.body as BalanceEntry[]).find(
        (e) => e.employeeId === empAId,
      );
      // Half day on the 6th + full day on the 10th of the test leave type; the comp-off day is a different type.
      expect(
        entry?.leaveTakenInPeriod?.find((t) => t.leaveTypeCode === 'TAL')?.days,
      ).toBe(1.5);
      expect(entry?.wfhDaysUsed).toBe(1);

      const other = await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR, period: `${YEAR}-07` })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const empty = (other.body as BalanceEntry[]).find(
        (e) => e.employeeId === empAId,
      );
      expect(empty?.leaveTakenInPeriod).toEqual([]);
      expect(empty?.wfhDaysUsed).toBe(0);
    });

    it('rejects a malformed period', async () => {
      await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR, period: '2026-13' })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(400);
    });

    it('MANAGER is scoped to only their own department', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      const ids = (res.body as BalanceEntry[]).map((e) => e.employeeId);
      expect(ids).toContain(empAId);
      expect(ids).not.toContain(outsideEmployeeId);
    });

    it('MANAGER passing a departmentId that is not their own gets nobody (a filter narrows, never widens)', async () => {
      const res = await request(app.getHttpServer())
        .get('/leave-tracker/balances')
        .query({ year: YEAR, departmentId: otherDepartmentId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      expect(res.body as BalanceEntry[]).toEqual([]);
    });
  });
});
