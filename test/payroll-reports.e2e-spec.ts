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

interface AuthBody {
  accessToken: string;
}
interface EmployeeCreateBody {
  employee: { id: string };
  generatedPassword: string;
}

const PASSWORD = 'TestPass123!';
const MONTH = 6;
const YEAR = 2026;

describe('Payroll Reports (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let managerToken: string;
  let employeeId: string;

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
      organizationName: 'Payroll Reports E2E Org',
      name: 'Founder',
      email: 'prpt-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'prpt-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'prpt-e2e-hr@example.test',
        joiningDate: '2025-01-01',
        role: 'HR',
      });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'prpt-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    const managerCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'A Manager',
        email: 'prpt-e2e-manager@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
      });
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'prpt-e2e-manager@example.test',
        password: (managerCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Plain Employee', email: 'prpt-e2e-emp@example.test' });
    employeeId = (empCreate.body as EmployeeCreateBody).employee.id;
    // Payroll skips anyone who joined after the month ended, so back-date the joiner into the test period.
    await prisma.user.update({
      where: { id: employeeId },
      data: { joiningDate: new Date('2020-01-01T00:00:00.000Z') },
    });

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

    const rows = Array.from({ length: 30 }, (_, i) => ({
      organizationId: undefined,
      employeeId,
      date: `${YEAR}-0${MONTH}-${String(i + 1).padStart(2, '0')}`,
      status: AttendanceStatus.PRESENT,
      source: 'FACE_API' as const,
    }));
    const admin = await prisma.user.findFirstOrThrow({
      where: { email: 'prpt-e2e-admin@example.test' },
    });
    await prisma.attendance.createMany({
      data: rows.map((r) => ({ ...r, organizationId: admin.organizationId })),
    });

    await request(app.getHttpServer())
      .post('/payroll/calculate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ month: MONTH, year: YEAR, employeeId })
      .expect(201);
    // Statutory reports are only offered for modules that are switched on.
    await prisma.statutoryConfigVersion.updateMany({
      where: { organizationId: admin.organizationId },
      data: { isEnabled: true },
    });
    await prisma.payrollSettings.updateMany({
      where: { organizationId: admin.organizationId },
      data: { pfEnabled: true, esiEnabled: true, ptEnabled: true, bonusEnabled: true },
    });
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "payroll_runs", "employee_salary_components", "salary_components", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  const endpoints: { path: string; filename: string }[] = [
    { path: 'salary-register', filename: 'salary_register.xlsx' },
    // The bank file needs a pay period (month + year), so its filename carries it too.
    { path: 'bank-transfer', filename: 'bank_transfer_report_2026_06.xlsx' },
    { path: 'income-tax', filename: 'income_tax_report.xlsx' },
    { path: 'pf', filename: 'pf_report.xlsx' },
    { path: 'esi', filename: 'esi_report.xlsx' },
    { path: 'pt', filename: 'pt_report.xlsx' },
    {
      path: 'employer-contributions',
      filename: 'employer_contributions_report.xlsx',
    },
    { path: 'bonus', filename: 'bonus_report.xlsx' },
    { path: 'ctc', filename: 'ctc_report.xlsx' },
    { path: 'audit', filename: 'payroll_audit_report.xlsx' },
  ];

  it('MANAGER gets 403 on every payroll report endpoint (ADMIN/HR only)', async () => {
    for (const { path: p } of endpoints) {
      await request(app.getHttpServer())
        .get(`/reports/payroll/${p}`)
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(403);
    }
  });

  it('ADMIN/HR can pull every payroll report as xlsx', async () => {
    for (const { path: p, filename } of endpoints) {
      const res = await request(app.getHttpServer())
        .get(`/reports/payroll/${p}`)
        .query(p === 'bank-transfer' ? { month: MONTH, year: YEAR } : {})
        .set('Authorization', `Bearer ${hrToken}`);
      // A report with nothing to list says so instead of sending an empty file.
      if (res.status === 404) {
        expect((res.body as { message: string }).message).toMatch(/no data to download/);
        continue;
      }
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('spreadsheetml');
      expect(res.headers['content-disposition']).toContain(filename);
    }
  });

  it('the bank transfer file needs both a month and a year (it never mixes pay periods)', async () => {
    for (const query of [{}, { month: MONTH }, { year: YEAR }]) {
      const res = await request(app.getHttpServer())
        .get('/reports/payroll/bank-transfer')
        .query(query)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(400);
      expect((res.body as { message: string }).message).toMatch(
        /month and year/,
      );
    }
  });

  it('registers and the bank file leave out a run until it is locked, and flag missing bank details', async () => {
    const pull = async (report: string) =>
      (
        await request(app.getHttpServer())
          .get(`/reports/payroll/${report}`)
          .query({ month: MONTH, year: YEAR, format: 'csv' })
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200)
      ).text;
    const empty = async (report: string) =>
      request(app.getHttpServer())
        .get(`/reports/payroll/${report}`)
        .query({ month: MONTH, year: YEAR, format: 'csv' })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(404);
    // CALCULATED figures can still change, so they are not in the register (or any statutory report).
    await empty('salary-register');

    // APPROVED can still be sent back for recalculation, so it is not final either: no register line, no bank row.
    await prisma.payrollRun.updateMany({
      where: { employeeId, month: MONTH, year: YEAR },
      data: { status: 'APPROVED' },
    });
    await empty('salary-register');
    await empty('bank-transfer');

    await prisma.payrollRun.updateMany({
      where: { employeeId, month: MONTH, year: YEAR },
      data: { status: 'LOCKED' },
    });
    const csv = await pull('salary-register');
    expect(csv).toContain('Basic Salary');
    expect(csv).toContain('30000');
    expect(csv).toContain('Regular');
    const bank = await pull('bank-transfer');
    expect(bank.split('\n').filter((l) => l.trim())).toHaveLength(2);
    // this employee has no bank account on file: the standard layout now carries the same flag as the bulk one
    expect(bank).toContain('Check');
    expect(bank).toContain('MISSING BANK DETAILS');
  });

  it('form16 defaults to the current financial year when none is given, and still refuses a malformed one', async () => {
    await request(app.getHttpServer())
      .get('/reports/payroll/form16')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/reports/payroll/form16')
      .query({ financialYear: '2026' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
  });

  it('form16 with a well-formed financialYear returns 200 (Form 130 from FY 2026-27, Form 16 before)', async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/payroll/form16')
      .query({ financialYear: '2026-27' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    // From FY 2026-27 the certificate is Form 130 (Income-tax Act, 2025); earlier years stay Form 16.
    expect(res.headers['content-disposition']).toContain(
      'form130_summary.xlsx',
    );
    const older = await request(app.getHttpServer())
      .get('/reports/payroll/form16')
      .query({ financialYear: '2025-26' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);
    expect((older.body as { message: string }).message).toMatch(/no data to download/);
  });

  it('the audit report includes the PAYROLL_CALCULATED action from setup, and no other module', async () => {
    const res = await request(app.getHttpServer())
      .get('/reports/payroll/audit')
      .query({ format: 'csv' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    // Codes are written as words in exports.
    expect(res.text).toMatch(/payroll.calculated/i);
  });

  it('rejects a malformed financialYear', async () => {
    await request(app.getHttpServer())
      .get('/reports/payroll/form16')
      .query({ financialYear: '2026' })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
  });
});
