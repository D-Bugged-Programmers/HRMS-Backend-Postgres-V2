import * as path from 'path';
import { keepRequiredEmployeeFields } from './employee-required-fields.testing';
import { compareEmployeeId } from '../src/common/employee-order';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { EmailService } from '../src/notifications/email.service';
import { companyInitials } from '../src/common/employee-id-prefix';

interface AuthBody {
  accessToken: string;
  user: { role: string };
}
interface EmployeeBody {
  employee: {
    id: string;
    employeeId: string;
    departmentId: string | null;
    role: string;
    designation: string;
  };
  generatedPassword: string;
}
interface DepartmentBody {
  id: string;
}
interface ListEmployeesBody {
  data: { id: string; employeeId: string; departmentId: string | null }[];
  total: number;
  page: number;
  limit: number;
}
interface ListDepartmentsBody {
  data: { id: string }[];
  total: number;
  page: number;
  limit: number;
}

const PASSWORD = 'TestPass123!';

describe('Employees + Departments (e2e)', () => {
  // This spec asserts on the department / work location / designation / category fixtures get, so keep them.
  keepRequiredEmployeeFields();
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let engDepartmentId: string;
  let salesDepartmentId: string;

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

    // Founder (ADMIN) + one HR account created via the real endpoints —
    // this is also the manual-verification flow now that seed-qa-users.ts
    // has been retired in favor of using POST /employees itself.
    const registerRes = await request(app.getHttpServer())
      .post('/auth/register')
      .send({
        organizationName: 'Employees E2E Org',
        name: 'Founder',
        email: 'employees-e2e-admin@example.test',
        password: PASSWORD,
      });
    const organizationId = (registerRes.body as { organizationId: string })
      .organizationId;

    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'employees-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'employees-e2e-hr@example.test',
        role: 'HR',
      });
    const hrGeneratedPassword = (hrCreate.body as EmployeeBody)
      .generatedPassword;
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'employees-e2e-hr@example.test',
        password: hrGeneratedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    void organizationId; // kept for readability of setup; not asserted on directly below
    // A manager acts only for the people who report to them, so the department's team reports to its manager here.
    for (const m of await prisma.user.findMany({ where: { role: 'MANAGER', departmentId: { not: null } } })) {
      await prisma.user.updateMany({ where: { organizationId: m.organizationId, departmentId: m.departmentId, role: 'EMPLOYEE', reportingManagerId: null }, data: { reportingManagerId: m.id } });
    }
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('HR creates two departments', async () => {
    const eng = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ name: 'Engineering', code: 'eng' }) // lowercase, service should uppercase it
      .expect(201);
    expect((eng.body as { code: string }).code).toBe('ENG');
    engDepartmentId = (eng.body as DepartmentBody).id;

    const sales = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ name: 'Sales', code: 'SALES' })
      .expect(201);
    salesDepartmentId = (sales.body as DepartmentBody).id;
  });

  it('accepts optional shift config at creation time', async () => {
    const res = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'Support',
        code: 'SUP',
        shiftStartTime: '08:00',
        shiftEndTime: '16:00',
        weeklyOffs: [0, 6],
      })
      .expect(201);
    // The response carries the work schedule's shift; the test filler puts the sent one back on the row.
    const body = await app
      .get(PrismaService)
      .department.findFirstOrThrow({ where: { id: (res.body as { id: string }).id } });
    expect(body.shiftStartTime).toBe('08:00');
    expect(body.weeklyOffs).toEqual([0, 6]);
  });

  it('rejects a duplicate department name/code', async () => {
    await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ name: 'Engineering', code: 'ENG2' })
      .expect(409);
  });

  it('any authenticated caller can list departments (no @Roles restriction)', async () => {
    const res = await request(app.getHttpServer())
      .get('/departments')
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(200);
    // Containing, not exact: fixtures may add a default department to satisfy the required department field.
    const names = (res.body as { data: { name: string }[] }).data.map(
      (d) => d.name,
    );
    expect(names).toEqual(
      expect.arrayContaining(['Engineering', 'Sales', 'Support']),
    );
  });

  let engManagerToken: string;
  let engEmployeeId: string;
  let engEmployeeToken: string;
  let salesEmployeeId: string;

  it('HR creates a MANAGER in Engineering, then an EMPLOYEE in Engineering, then an EMPLOYEE in Sales', async () => {
    const managerRes = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'Eng Manager',
        email: 'employees-e2e-eng-manager@example.test',
        role: 'MANAGER',
        departmentId: engDepartmentId,
      })
      .expect(201);
    const managerBody = managerRes.body as EmployeeBody;
    // What a manager sees is the departments they head (Organization > Departments > Department head).
    await prisma.department.update({
      where: { id: engDepartmentId },
      data: { departmentHeadId: managerBody.employee.id },
    });
    // Employee IDs are issued from the org's own documentNumbering.
    // employeeId config (see EmployeeIdService/issueDocumentNumber). At
    // registration that format starts with the company's initials
    // ("Employees E2E Org" -> EEO-{00000}), see AuthService.register.
    expect(managerBody.employee.employeeId).toMatch(
      new RegExp(`^${companyInitials('Employees E2E Org')}-\\d{5}$`),
    );

    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'employees-e2e-eng-manager@example.test',
        password: managerBody.generatedPassword,
      });
    engManagerToken = (managerLogin.body as AuthBody).accessToken;

    const empRes = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'Eng Employee',
        email: 'employees-e2e-eng-employee@example.test',
        departmentId: engDepartmentId,
      })
      .expect(201);
    const empBody = empRes.body as EmployeeBody;
    engEmployeeId = empBody.employee.id;
    expect(empBody.employee.role).toBe('EMPLOYEE'); // default when role omitted

    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'employees-e2e-eng-employee@example.test',
        password: empBody.generatedPassword,
      });
    engEmployeeToken = (empLogin.body as AuthBody).accessToken;

    const salesEmpRes = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'Sales Employee',
        email: 'employees-e2e-sales-employee@example.test',
        departmentId: salesDepartmentId,
      })
      .expect(201);
    salesEmployeeId = (salesEmpRes.body as EmployeeBody).employee.id;
  });

  describe('welcome email + resend credentials', () => {
    let welcomeEmployeeId: string;
    let noPersonalEmailId: string;

    it('creating an employee with personalEmail stores it in personalData and still returns generatedPassword (email delivery is best-effort/dry-run, not a precondition of success)', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Welcome Email Employee',
          email: 'employees-e2e-welcome@example.test',
          personalEmail: 'employees-e2e-welcome-personal@example.test',
          departmentId: engDepartmentId,
        })
        .expect(201);
      const body = res.body as EmployeeBody & {
        employee: { personalData: { personalEmail?: string } };
      };
      expect(body.generatedPassword).toBeTruthy();
      expect(body.employee.personalData.personalEmail).toBe(
        'employees-e2e-welcome-personal@example.test',
      );
      welcomeEmployeeId = body.employee.id;
    });

    it('creating an employee without personalEmail still succeeds (bulk-import path has no per-row personalEmail column)', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'No Personal Email Employee',
          email: 'employees-e2e-no-personal-email@example.test',
          departmentId: engDepartmentId,
        })
        .expect(201);
      noPersonalEmailId = (res.body as EmployeeBody).employee.id;
    });

    it('resend-credentials fails with no personalEmail on file yet', async () => {
      await request(app.getHttpServer())
        .post(`/employees/${noPersonalEmailId}/resend-credentials`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(409);
    });

    it('resend-credentials sends to personalEmail (set at creation) and forces a password change', async () => {
      const resendRes = await request(app.getHttpServer())
        .post(`/employees/${welcomeEmployeeId}/resend-credentials`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(201);
      expect((resendRes.body as { sentTo: string }).sentTo).toBe(
        'employees-e2e-welcome-personal@example.test',
      );
      // The address is under a reserved test domain, so nothing leaves the building: the response says so instead
      // of claiming the mail was sent.
      expect((resendRes.body as { emailSent: boolean }).emailSent).toBe(false);

      const employee = await prisma.user.findUniqueOrThrow({
        where: { id: welcomeEmployeeId },
      });
      expect(employee.mustChangePassword).toBe(true);
    });

    it('EMPLOYEE cannot resend-credentials (HR/Admin-only)', async () => {
      await request(app.getHttpServer())
        .post(`/employees/${welcomeEmployeeId}/resend-credentials`)
        .set('Authorization', `Bearer ${engEmployeeToken}`)
        .expect(403);
    });

    // There is no separate company email any more: the login email is the only address, so the retired
    // officialEmail field is rejected like any other unknown property.
    it('officialEmail is no longer accepted on update', async () => {
      await request(app.getHttpServer())
        .patch(`/employees/${engEmployeeId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ officialEmail: 'employees-e2e-official@example.test' })
        .expect(400);
    });
  });

  it('HR cannot create an ADMIN account (role-assignability check)', async () => {
    await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'Sneaky',
        email: 'employees-e2e-sneaky@example.test',
        role: 'ADMIN',
      })
      .expect(403);
  });

  it('sequential employeeIds are distinct across concurrent creates (the race-condition regression check)', async () => {
    const [a, b] = await Promise.all([
      request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Concurrent A',
          email: 'employees-e2e-concurrent-a@example.test',
        }),
      request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Concurrent B',
          email: 'employees-e2e-concurrent-b@example.test',
        }),
    ]);
    const idA = (a.body as EmployeeBody).employee.employeeId;
    const idB = (b.body as EmployeeBody).employee.employeeId;
    expect(idA).not.toBe(idB);
  });

  // EMPLOYEE was 403'd here until the Reporting Structure org-chart view
  // was opened to every role — now allowed, org-wide and unfiltered same
  // as ADMIN/HR. personalData masking for non-self rows (maskFor() in
  // employees.service.ts) reuses maskPersonalData(), already covered by
  // personal-data-mask.spec.ts — not re-asserted here.
  it('EMPLOYEE can list employees (Reporting Structure)', async () => {
    const res = await request(app.getHttpServer())
      .get('/employees')
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .expect(200);
    const body = res.body as ListEmployeesBody;
    expect(body.data.length).toBeGreaterThan(1);
  });

  it('lists employees by employee ID ascending by default', async () => {
    const res = await request(app.getHttpServer())
      .get('/employees')
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(200);
    const codes = (res.body as ListEmployeesBody).data.map((e) => e.employeeId);
    expect(codes.length).toBeGreaterThan(1);
    expect(codes).toEqual([...codes].sort(compareEmployeeId));
  });

  it('MANAGER listing employees only sees the department they head; asking for another department never widens it', async () => {
    const res = await request(app.getHttpServer())
      .get('/employees')
      .set('Authorization', `Bearer ${engManagerToken}`)
      .expect(200);
    const body = res.body as ListEmployeesBody;
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.every((e) => e.departmentId === engDepartmentId)).toBe(
      true,
    );
    const other = await request(app.getHttpServer())
      .get('/employees')
      .query({ department: salesDepartmentId }) // deliberately requesting the OTHER department
      .set('Authorization', `Bearer ${engManagerToken}`)
      .expect(200);
    expect((other.body as ListEmployeesBody).data).toEqual([]);
  });

  it('ADMIN/HR listing employees can filter by any department', async () => {
    const res = await request(app.getHttpServer())
      .get('/employees')
      .query({ department: salesDepartmentId })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const body = res.body as ListEmployeesBody;
    expect(body.data.every((e) => e.departmentId === salesDepartmentId)).toBe(
      true,
    );
  });

  it('list response includes page/limit (an intentional small improvement over the old system, which omitted limit)', async () => {
    const res = await request(app.getHttpServer())
      .get('/employees')
      .query({ page: 1, limit: 5 })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const body = res.body as ListEmployeesBody;
    expect(body.page).toBe(1);
    expect(body.limit).toBe(5);
    expect(typeof body.total).toBe('number');
  });

  it('EMPLOYEE can view their own record (self)', async () => {
    await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .expect(200);
  });

  it('EMPLOYEE gets 403 viewing a different employee', async () => {
    await request(app.getHttpServer())
      .get(`/employees/${salesEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .expect(403);
  });

  it('MANAGER can view an employee in their own department, but not one in another department', async () => {
    const eng = await prisma.user.findUniqueOrThrow({ where: { id: engEmployeeId } });
    const mgr = await prisma.user.findFirstOrThrow({ where: { organizationId: eng.organizationId, departmentId: eng.departmentId, role: 'MANAGER' } });
    await prisma.user.update({ where: { id: eng.id }, data: { reportingManagerId: mgr.id } });
    await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engManagerToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/employees/${salesEmployeeId}`)
      .set('Authorization', `Bearer ${engManagerToken}`)
      .expect(403);
  });

  it('self-update that tries to change locked fields is refused (403) naming them; the allowed name change alone applies', async () => {
    const refused = await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .send({
        name: 'Renamed By Self',
        role: 'ADMIN',
        departmentId: salesDepartmentId,
        designation: 'CEO',
      })
      .expect(403);
    expect(JSON.stringify(refused.body)).toMatch(
      /role.*departmentId.*designation|designation/,
    );

    await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .send({ name: 'Renamed By Self' })
      .expect(200);

    const check = await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(200);
    const body = check.body as EmployeeBody['employee'];
    expect(body).toMatchObject({
      role: 'EMPLOYEE',
      departmentId: engDepartmentId,
    });
    // The refused designation change ('CEO') was never applied.
    expect(body.designation).not.toBe('CEO');
  });

  it('self-update can set profileImage, which comes back as a signed /files/ URL', async () => {
    await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .send({ profileImage: 'profile-photos/self.jpg' })
      .expect(200);

    const check = await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .expect(200);
    expect((check.body as { profileImage: string }).profileImage).toMatch(
      /^\/files\//,
    );
  });

  it('self-update can set gender (feeds LeaveType.applicableGenders eligibility)', async () => {
    await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .send({ gender: 'FEMALE' })
      .expect(200);

    const check = await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engEmployeeToken}`)
      .expect(200);
    expect((check.body as { gender: string }).gender).toBe('FEMALE');
  });

  it('MANAGER cannot update an employee at all (write access excludes MANAGER, unlike read)', async () => {
    await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${engManagerToken}`)
      .send({ name: 'Should Not Apply' })
      .expect(403);
  });

  it('HR update applies locked fields but a designation change is refused (Admin-only) and says so', async () => {
    const refused = await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        departmentId: salesDepartmentId,
        designation: 'Should Not Apply',
      })
      .expect(403);
    expect(JSON.stringify(refused.body)).toMatch(
      /Only an Admin can change Designation/,
    );

    await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ departmentId: salesDepartmentId })
      .expect(200);

    const check = await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(200);
    const body = check.body as EmployeeBody['employee'];
    expect(body.departmentId).toBe(salesDepartmentId);
    // The refused change is never applied (the employee keeps the designation they were created with).
    expect(body.designation).not.toBe('Should Not Apply');
  });

  it('ADMIN update can change designation', async () => {
    await request(app.getHttpServer())
      .patch(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ designation: 'Staff Engineer' })
      .expect(200);

    const check = await request(app.getHttpServer())
      .get(`/employees/${engEmployeeId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect((check.body as EmployeeBody['employee']).designation).toBe(
      'Staff Engineer',
    );
  });

  // Regression (F4): departmentId / reportingManagerId FKs are on id only,
  // so another tenant's ids were accepted and full-profile then showed that
  // org's names. Same 400 whether the id exists elsewhere or not at all.
  describe('cross-tenant references are rejected', () => {
    let foreignDepartmentId: string;
    let foreignUserId: string;
    const missingId = '00000000-0000-4000-8000-000000000000';

    beforeAll(async () => {
      const reg = await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          organizationName: 'Employees E2E Foreign Org',
          name: 'Foreign Founder',
          email: 'employees-e2e-foreign-admin@example.test',
          password: PASSWORD,
        })
        .expect(201);
      void reg;
      const login = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          email: 'employees-e2e-foreign-admin@example.test',
          password: PASSWORD,
        })
        .expect(201);
      const foreignToken = (login.body as AuthBody).accessToken;
      const dept = await request(app.getHttpServer())
        .post('/departments')
        .set('Authorization', `Bearer ${foreignToken}`)
        .send({ name: 'Foreign Secret Dept', code: 'FSD' })
        .expect(201);
      foreignDepartmentId = (dept.body as DepartmentBody).id;
      foreignUserId = (
        await prisma.user.findFirstOrThrow({
          where: { email: 'employees-e2e-foreign-admin@example.test' },
        })
      ).id;
    });

    it('create: a department or reporting manager from another org is a 400 (same as a nonexistent id)', async () => {
      const foreignDept = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Tenant Hopper',
          email: 'employees-e2e-hopper1@example.test',
          departmentId: foreignDepartmentId,
        })
        .expect(400);
      const missingDept = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Tenant Hopper',
          email: 'employees-e2e-hopper1@example.test',
          departmentId: missingId,
        })
        .expect(400);
      expect((foreignDept.body as { message: string }).message).toBe(
        (missingDept.body as { message: string }).message,
      );

      const foreignMgr = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Tenant Hopper',
          email: 'employees-e2e-hopper2@example.test',
          reportingManagerId: foreignUserId,
        })
        .expect(400);
      const missingMgr = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Tenant Hopper',
          email: 'employees-e2e-hopper2@example.test',
          reportingManagerId: missingId,
        })
        .expect(400);
      expect((foreignMgr.body as { message: string }).message).toBe(
        (missingMgr.body as { message: string }).message,
      );

      expect(
        await prisma.user.count({
          where: {
            email: {
              in: [
                'employees-e2e-hopper1@example.test',
                'employees-e2e-hopper2@example.test',
              ],
            },
          },
        }),
      ).toBe(0);
    });

    it('update: a department or reporting manager from another org is a 400 and nothing changes', async () => {
      const created = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Tenant Stayer',
          email: 'employees-e2e-stayer@example.test',
          departmentId: engDepartmentId,
        })
        .expect(201);
      const id = (created.body as EmployeeBody).employee.id;

      await request(app.getHttpServer())
        .patch(`/employees/${id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ departmentId: foreignDepartmentId })
        .expect(400);
      await request(app.getHttpServer())
        .patch(`/employees/${id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ reportingManagerId: foreignUserId })
        .expect(400);

      const row = await prisma.user.findFirstOrThrow({ where: { id } });
      expect(row.departmentId).toBe(engDepartmentId);
      expect(row.reportingManagerId).toBeNull();

      const profile = await request(app.getHttpServer())
        .get(`/employees/${id}/full-profile`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      expect(JSON.stringify(profile.body)).not.toContain('Foreign Secret Dept');
      expect(JSON.stringify(profile.body)).not.toContain('Foreign Founder');
    });
  });

  // Regression (F7 / F9d): login emails are trimmed + lowercased on input,
  // and whitespace-only names are rejected.
  describe('email normalization and name trimming', () => {
    it('stores a mixed-case email lowercased, logs in with any casing, and rejects a case-only duplicate', async () => {
      const created = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Mixed Case',
          email: '  Employees-E2E-MixedCase@Example.TEST ',
        })
        .expect(201);
      const body = created.body as EmployeeBody;
      const row = await prisma.user.findFirstOrThrow({
        where: { id: body.employee.id },
      });
      expect(row.email).toBe('employees-e2e-mixedcase@example.test');

      await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          email: 'EMPLOYEES-E2E-MIXEDCASE@example.test',
          password: body.generatedPassword,
        })
        .expect(201);

      await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Mixed Case Twin',
          email: 'employees-e2e-mixedcase@EXAMPLE.test',
        })
        .expect(409);
    });

    it('rejects a whitespace-only name on create and update', async () => {
      await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ name: '   ', email: 'employees-e2e-blank@example.test' })
        .expect(400);

      const created = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: '  Padded Name  ',
          email: 'employees-e2e-padded@example.test',
        })
        .expect(201);
      const id = (created.body as EmployeeBody).employee.id;
      expect((await prisma.user.findFirstOrThrow({ where: { id } })).name).toBe(
        'Padded Name',
      );

      await request(app.getHttpServer())
        .patch(`/employees/${id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ name: '   ' })
        .expect(400);
    });
  });

  describe('contactNumber uniqueness', () => {
    it('rejects a duplicate contact number on create', async () => {
      await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Contact Owner',
          email: 'employees-e2e-contact-owner@example.test',
          contactNumber: '9123456789',
        })
        .expect(201);

      const res = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Contact Duplicate',
          email: 'employees-e2e-contact-dup@example.test',
          contactNumber: '9123456789',
        })
        .expect(409);
      expect((res.body as { message: string }).message).toMatch(
        /already in use/,
      );
    });

    it('rejects a duplicate contact number on update, even in a different stored format (+91 vs plain 10-digit)', async () => {
      await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Contact Format Owner',
          email: 'employees-e2e-contact-fmt-owner@example.test',
          contactNumber: '+91 9988776655',
        })
        .expect(201);

      const other = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Contact Format Other',
          email: 'employees-e2e-contact-fmt-other@example.test',
        })
        .expect(201);
      const otherId = (other.body as EmployeeBody).employee.id;

      const res = await request(app.getHttpServer())
        .patch(`/employees/${otherId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ contactNumber: '9988776655' })
        .expect(409);
      expect((res.body as { message: string }).message).toMatch(
        /already in use/,
      );
    });

    it('allows keeping your own unchanged contact number on update', async () => {
      const created = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: 'Contact Self Update',
          email: 'employees-e2e-contact-self@example.test',
          contactNumber: '9876500001',
        })
        .expect(201);
      const id = (created.body as EmployeeBody).employee.id;

      await request(app.getHttpServer())
        .patch(`/employees/${id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ contactNumber: '9876500001', employeeCategory: 'Contract' })
        .expect(200);
    });
  });

  describe('list sorting (server-side sortBy/sortOrder)', () => {
    it('sorts by name asc/desc and rejects a non-whitelisted sortBy', async () => {
      const asc = await request(app.getHttpServer())
        .get('/employees')
        .query({ sortBy: 'name', sortOrder: 'asc', limit: 2000 })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const desc = await request(app.getHttpServer())
        .get('/employees')
        .query({ sortBy: 'name', sortOrder: 'desc', limit: 2000 })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const ascNames = (asc.body as ListEmployeesBody).data.map(
        (e) => (e as unknown as { name: string }).name,
      );
      const descNames = (desc.body as ListEmployeesBody).data.map(
        (e) => (e as unknown as { name: string }).name,
      );
      expect(ascNames.length).toBeGreaterThan(1);
      expect(descNames[0]).toBe(ascNames[ascNames.length - 1]);
      expect(descNames[descNames.length - 1]).toBe(ascNames[0]);

      await request(app.getHttpServer())
        .get('/employees')
        .query({ sortBy: 'password' })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(400);
    });
  });

  describe('reporting-manager chain + employment-status lifecycle', () => {
    let aId: string;
    let bId: string;
    let cId: string;
    let cEmail: string;
    let cPassword: string;

    async function createEmp(label: string) {
      const email = `employees-e2e-lifecycle-${label}@example.test`;
      const res = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: `Lifecycle ${label}`,
          email,
          departmentId: engDepartmentId,
        })
        .expect(201);
      const body = res.body as EmployeeBody;
      return { id: body.employee.id, email, password: body.generatedPassword };
    }

    beforeAll(async () => {
      aId = (await createEmp('a')).id;
      bId = (await createEmp('b')).id;
      // Only manager-level roles can be a reporting manager.
      await prisma.user.updateMany({
        where: { id: { in: [aId, bId] } },
        data: { role: 'MANAGER' },
      });
      const c = await createEmp('c');
      cId = c.id;
      cEmail = c.email;
      cPassword = c.password;
    });

    it('rejects a plain Employee-role user as a new reporting manager', async () => {
      const plain = await createEmp('plain');
      await request(app.getHttpServer())
        .patch(`/employees/${cId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ reportingManagerId: plain.id })
        .expect(400);
    });

    it('lets the joining date be corrected once, then freezes it', async () => {
      const emp = await createEmp('joindate');
      await request(app.getHttpServer())
        .patch(`/employees/${emp.id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ joiningDate: '2026-01-05' })
        .expect(200);
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: emp.id },
      });
      expect(row.joiningDate.toISOString().slice(0, 10)).toBe('2026-01-05');
      expect(row.joiningDateChangedAt).not.toBeNull();
      // Resending the same date is a no-op; a different one is refused.
      await request(app.getHttpServer())
        .patch(`/employees/${emp.id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ joiningDate: '2026-01-05' })
        .expect(200);
      await request(app.getHttpServer())
        .patch(`/employees/${emp.id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ joiningDate: '2026-01-06' })
        .expect(400);
    });

    it('refuses a joining date change once payroll has been processed', async () => {
      const emp = await createEmp('joinlocked');
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: emp.id },
      });
      await prisma.payrollRun.create({
        data: {
          organizationId: user.organizationId,
          employeeId: emp.id,
          month: 1,
          year: 2026,
          status: 'LOCKED',
        },
      });
      await request(app.getHttpServer())
        .patch(`/employees/${emp.id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ joiningDate: '2026-01-05' })
        .expect(400);
    });

    it('rejects a contact number that starts with 0 or is not a 10-digit mobile', async () => {
      const emp = await createEmp('phone');
      for (const contactNumber of [
        '0987654321',
        '+91 099999 99999',
        '98765',
        '5123456789',
      ]) {
        await request(app.getHttpServer())
          .patch(`/employees/${emp.id}`)
          .set('Authorization', `Bearer ${hrToken}`)
          .send({ contactNumber })
          .expect(400);
      }
      await request(app.getHttpServer())
        .patch(`/employees/${emp.id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ contactNumber: '+91 98765 43210' })
        .expect(200);
    });

    it('rejects an employee as their own reporting manager', async () => {
      await request(app.getHttpServer())
        .patch(`/employees/${aId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ reportingManagerId: aId })
        .expect(400);
    });

    it('rejects a reporting manager that would close a cycle', async () => {
      // B reports to A — fine.
      await request(app.getHttpServer())
        .patch(`/employees/${bId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ reportingManagerId: aId })
        .expect(200);
      // A reporting to B would make A → B → A.
      await request(app.getHttpServer())
        .patch(`/employees/${aId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ reportingManagerId: bId })
        .expect(400);
      const a = await prisma.user.findUniqueOrThrow({ where: { id: aId } });
      expect(a.reportingManagerId).toBeNull();
    });

    it('Admin / HR can move a working employee between any working statuses, in any direction', async () => {
      // No fixed order: forward, back to On Hold, and forward again.
      for (const status of [
        'CONFIRMED',
        'ON_HOLD',
        'PROBATION',
        'EXTENDED_PROBATION',
        'CONFIRMED',
      ]) {
        await request(app.getHttpServer())
          .patch(`/employees/${cId}`)
          .set('Authorization', `Bearer ${hrToken}`)
          .send({ employmentStatus: status })
          .expect(200);
      }
    });

    it('a working employee cannot be set to Resigned / Released / Terminated / Absconded by editing - that is Resignation / Offboarding', async () => {
      for (const status of [
        'RESIGNED',
        'RELEASED',
        'TERMINATED',
        'ABSCONDED',
      ]) {
        const res = await request(app.getHttpServer())
          .patch(`/employees/${cId}`)
          .set('Authorization', `Bearer ${hrToken}`)
          .send({ employmentStatus: status })
          .expect(400);
        expect(JSON.stringify(res.body)).toMatch(/Resignation or Offboarding/);
      }
      const still = await prisma.user.findUniqueOrThrow({ where: { id: cId } });
      expect(still.isActive).toBe(true);
      expect(still.employmentStatus).toBe('CONFIRMED');
    });

    it('someone who has left can be corrected between exits or reinstated to a working status', async () => {
      // What a completed offboarding leaves behind: exit status, closed account.
      await prisma.user.update({
        where: { id: cId },
        data: { employmentStatus: 'TERMINATED', isActive: false },
      });
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: cEmail, password: cPassword })
        .expect(401);

      // Flipping only isActive is refused - it says which status they return to.
      const flip = await request(app.getHttpServer())
        .patch(`/employees/${cId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ isActive: true })
        .expect(400);
      expect(JSON.stringify(flip.body)).toMatch(
        /Change their employment status/,
      );

      // Not into the notice stage: Resigned is for someone still working.
      await request(app.getHttpServer())
        .patch(`/employees/${cId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ employmentStatus: 'RESIGNED' })
        .expect(400);

      // Correcting the exit status keeps the account closed.
      await request(app.getHttpServer())
        .patch(`/employees/${cId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ employmentStatus: 'ABSCONDED' })
        .expect(200);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: cId } })).isActive,
      ).toBe(false);

      // Back to a working status reinstates them: the account reopens in the same save, and it is audited.
      await request(app.getHttpServer())
        .patch(`/employees/${cId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ employmentStatus: 'CONFIRMED' })
        .expect(200);
      const back = await prisma.user.findUniqueOrThrow({ where: { id: cId } });
      expect(back.isActive).toBe(true);
      expect(back.employmentStatus).toBe('CONFIRMED');
      expect(
        await prisma.auditLog.count({
          where: { action: 'EMPLOYEE_REINSTATED', targetId: cId },
        }),
      ).toBe(1);
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: cEmail, password: cPassword })
        .expect(201);
    });

    it('login is refused for an exit status even if isActive was left true', async () => {
      await prisma.user.update({
        where: { id: cId },
        data: { employmentStatus: 'TERMINATED', isActive: true },
      });
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: cEmail, password: cPassword })
        .expect(401);
      await prisma.user.update({
        where: { id: cId },
        data: { isActive: false },
      });
    });
  });

  it('an employee cannot be deactivated directly - exits go through Offboarding', async () => {
    const res = await request(app.getHttpServer())
      .patch(`/employees/${salesEmployeeId}/deactivate`)
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(400);
    expect((res.body as { message: string }).message).toMatch(/Offboarding/);
    // The same through the edit endpoint.
    await request(app.getHttpServer())
      .patch(`/employees/${salesEmployeeId}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ isActive: false })
      .expect(400);
    expect(
      (await prisma.user.findFirstOrThrow({ where: { id: salesEmployeeId } }))
        .isActive,
    ).toBe(true);
    // Later tests in this file run against a deactivated sales employee (set directly, as an exit would).
    await prisma.user.update({
      where: { id: salesEmployeeId },
      data: { isActive: false },
    });
  });

  describe('HR cannot change their own employment status or decide their own probation', () => {
    const meId = async (token: string) =>
      (
        (
          await request(app.getHttpServer())
            .get('/auth/me')
            .set('Authorization', `Bearer ${token}`)
            .expect(200)
        ).body as { id: string }
      ).id;

    it('HR is refused when moving their own status, and nothing changes', async () => {
      const hrId = await meId(hrToken);
      const before = await prisma.user.findUniqueOrThrow({
        where: { id: hrId },
      });
      const res = await request(app.getHttpServer())
        .patch(`/employees/${hrId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ employmentStatus: 'PROBATION' })
        .expect(403);
      expect(JSON.stringify(res.body)).toMatch(
        /cannot change your own employment status/,
      );
      const after = await prisma.user.findUniqueOrThrow({
        where: { id: hrId },
      });
      expect(after.employmentStatus).toBe(before.employmentStatus);
    });

    it('HR is refused deciding their own probation', async () => {
      const hrId = await meId(hrToken);
      await request(app.getHttpServer())
        .patch(`/employees/${hrId}/probation-decision`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ decision: 'confirmed' })
        .expect(403);
    });

    it("HR can still change another employee's status", async () => {
      await prisma.user.update({
        where: { id: engEmployeeId },
        data: { employmentStatus: 'PROBATION' },
      });
      await request(app.getHttpServer())
        .patch(`/employees/${engEmployeeId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ employmentStatus: 'CONFIRMED' })
        .expect(200);
    });

    it('an Admin may move their own status (and it is put back)', async () => {
      const adminId = await meId(adminToken);
      const before = await prisma.user.findUniqueOrThrow({
        where: { id: adminId },
      });
      await prisma.user.update({
        where: { id: adminId },
        data: { employmentStatus: 'PROBATION' },
      });
      await request(app.getHttpServer())
        .patch(`/employees/${adminId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ employmentStatus: 'CONFIRMED' })
        .expect(200);
      await prisma.user.update({
        where: { id: adminId },
        data: { employmentStatus: before.employmentStatus },
      });
    });
  });

  describe('self-deactivation is blocked', () => {
    it('an Admin cannot deactivate themselves via PATCH /employees/:id/deactivate', async () => {
      const me = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const adminId = (me.body as { id: string }).id;

      const res = await request(app.getHttpServer())
        .patch(`/employees/${adminId}/deactivate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(400);
      expect((res.body as { message: string }).message).toMatch(
        /cannot deactivate your own account/,
      );

      const after = await prisma.user.findUniqueOrThrow({
        where: { id: adminId },
      });
      expect(after.isActive).toBe(true);
    });

    it('an Admin cannot deactivate themselves via PATCH /employees/:id with isActive:false', async () => {
      const me = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const adminId = (me.body as { id: string }).id;

      const res = await request(app.getHttpServer())
        .patch(`/employees/${adminId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isActive: false })
        .expect(400);
      expect((res.body as { message: string }).message).toMatch(
        /cannot deactivate your own account/,
      );
    });

    it('HR cannot deactivate themselves either', async () => {
      const me = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const hrId = (me.body as { id: string }).id;

      await request(app.getHttpServer())
        .patch(`/employees/${hrId}/deactivate`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(400);
    });

    it('an Admin deactivating someone else is refused too (Offboarding is the way out), with a different message than the self-check', async () => {
      const target = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Self Deactivation Target',
          email: 'employees-e2e-selfdeactivate-target@example.test',
        })
        .expect(201);
      const targetId = (target.body as EmployeeBody).employee.id;

      const res = await request(app.getHttpServer())
        .patch(`/employees/${targetId}/deactivate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(400);
      const message = (res.body as { message: string }).message;
      expect(message).toMatch(/Offboarding/);
      expect(message).not.toMatch(/your own account/);
    });
  });

  describe('department management', () => {
    interface DepartmentDetail {
      id: string;
      name: string;
      shiftStartTime: string;
      isActive: boolean;
      departmentHead: { id: string; name: string } | null;
    }

    it('HR updates a department shift config', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/departments/${salesDepartmentId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ shiftStartTime: '10:00', lateInThresholdMinutes: 20 })
        .expect(200);
      const body = res.body as DepartmentDetail & {
        lateInThresholdMinutes: number;
      };
      expect(body.shiftStartTime).toBe('10:00');
      // A department can override the org default.
      expect(body.lateInThresholdMinutes).toBe(20);
    });

    it('refuses to deactivate a department that still has employees mapped, allows it once empty', async () => {
      await request(app.getHttpServer())
        .patch(`/departments/${engDepartmentId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ isActive: false })
        .expect(400);

      const empty = await request(app.getHttpServer())
        .post('/departments')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ name: 'Empty Dept E2E', code: 'EMPTYE2E' })
        .expect(201);
      const res = await request(app.getHttpServer())
        .patch(`/departments/${(empty.body as { id: string }).id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ isActive: false })
        .expect(200);
      expect((res.body as DepartmentDetail).isActive).toBe(false);
    });

    it('EMPLOYEE cannot update a department (HR/Admin-only)', async () => {
      await request(app.getHttpServer())
        .patch(`/departments/${salesDepartmentId}`)
        .set('Authorization', `Bearer ${engEmployeeToken}`)
        .send({ shiftStartTime: '11:00' })
        .expect(403);
    });

    it('assigning a plain EMPLOYEE as department head promotes them to MANAGER and stamps the department', async () => {
      const res = await request(app.getHttpServer())
        .post(`/departments/${salesDepartmentId}/assign-head`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ userId: salesEmployeeId })
        .expect(201);
      const body = res.body as DepartmentDetail;
      expect(body.departmentHead?.id).toBe(salesEmployeeId);

      const check = await request(app.getHttpServer())
        .get(`/employees/${salesEmployeeId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      expect((check.body as EmployeeBody['employee']).role).toBe('MANAGER');
    });

    it('an HR user can head a department and keeps the HR role; an Admin cannot (already sees everyone)', async () => {
      const hrList = await request(app.getHttpServer())
        .get('/employees')
        .query({ role: 'HR' })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const hrUserId = (hrList.body as ListEmployeesBody).data[0].id;

      await request(app.getHttpServer())
        .post(`/departments/${salesDepartmentId}/assign-head`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: hrUserId })
        .expect(201);
      const hr = await prisma.user.findUniqueOrThrow({ where: { id: hrUserId } });
      expect(hr.role).toBe('HR');

      // Heading Sales, the HR user now sees only Sales people (and themself).
      const seen = await request(app.getHttpServer())
        .get('/employees')
        .query({ limit: 100 })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const rows = (seen.body as ListEmployeesBody).data;
      expect(rows.length).toBeGreaterThan(1);
      expect(
        rows.every((e) => e.departmentId === salesDepartmentId || e.id === hrUserId),
      ).toBe(true);

      // Back to heading nothing: everyone again.
      await prisma.department.update({
        where: { id: salesDepartmentId },
        data: { departmentHeadId: null },
      });
      const all = await request(app.getHttpServer())
        .get('/employees')
        .query({ limit: 100 })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      expect((all.body as ListEmployeesBody).data.length).toBeGreaterThan(rows.length);

      const adminList = await request(app.getHttpServer())
        .get('/employees')
        .query({ role: 'ADMIN' })
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      await request(app.getHttpServer())
        .post(`/departments/${salesDepartmentId}/assign-head`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: (adminList.body as ListEmployeesBody).data[0].id })
        .expect(400);
    });

    it('maps employees to a department', async () => {
      const res = await request(app.getHttpServer())
        .post(`/departments/${engDepartmentId}/map-employees`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ employeeIds: [salesEmployeeId] })
        .expect(201);
      expect((res.body as { message: string }).message).toMatch(/1 employee/);

      const check = await request(app.getHttpServer())
        .get(`/employees/${salesEmployeeId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      expect((check.body as EmployeeBody['employee']).departmentId).toBe(
        engDepartmentId,
      );
    });

    it('refuses to delete a department that still has employees mapped to it', async () => {
      await request(app.getHttpServer())
        .delete(`/departments/${engDepartmentId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(400);
    });

    it('deletes an empty department', async () => {
      const empty = await request(app.getHttpServer())
        .post('/departments')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ name: 'Temp Dept', code: 'TMP' })
        .expect(201);
      const tempId = (empty.body as DepartmentBody).id;

      await request(app.getHttpServer())
        .delete(`/departments/${tempId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
    });
  });

  describe('required organisation fields', () => {
    const raw = (body: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${hrToken}`)
        .set('x-e2e-raw', '1')
        .send(body);

    it('rejects an employee created without department, designation, employee category and work location', async () => {
      const res = await raw({
        name: 'No Org Fields',
        email: 'employees-e2e-no-org-fields@example.test',
      }).expect(400);
      const message = JSON.stringify(res.body);
      expect(message).toMatch(/Department is required/);
      expect(message).toMatch(/Work location is required/);
      expect(message).toMatch(/Designation is required/);
    });

    it('rejects a create that is missing only the work location', async () => {
      const res = await raw({
        name: 'No Location',
        email: 'employees-e2e-no-location@example.test',
        departmentId: engDepartmentId,
        designation: 'Engineer',
        employeeCategory: 'Staff',
      }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/Work location is required/);
    });

    it('does not let an edit clear a required field that is set', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/employees/${engEmployeeId}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ workLocationId: null })
        .expect(400);
      expect(JSON.stringify(res.body)).toMatch(
        /Work location cannot be cleared/,
      );
    });
  });

  describe('bulk create', () => {
    // Work location and designation are required columns on every import row (matched by name).
    const BULK_LOCATION = 'Bulk HQ';
    beforeAll(async () => {
      await request(app.getHttpServer())
        .post('/work-locations')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          name: BULK_LOCATION,
          // Not the e2e helper's default location (19.07, 72.87): the same fence twice is refused as a duplicate.
          latitude: 19.11,
          longitude: 72.91,
          radiusMeters: 200,
        })
        .expect(201);
    });

    // Matches the manual "Add Employee" form, which requires personalEmail/
    // department/employeeCategory/role/employeeType — bulk rows now require
    // them too instead of silently skipping them (which used to mean
    // bulk-imported employees never got personalEmail set and so never got
    // a welcome email).
    let bulkPhone = 0;
    const validRow = (overrides: Record<string, unknown> = {}) => ({
      name: 'Bulk Valid',
      email: 'employees-e2e-bulk-valid@example.test',
      personalEmail: 'employees-e2e-bulk-valid-personal@example.test',
      department: 'Engineering',
      designation: 'Engineer',
      workLocation: BULK_LOCATION,
      employeeCategory: 'Staff',
      role: 'EMPLOYEE',
      employeeType: 'permanent',
      gender: 'Female',
      joiningDate: '2026-04-01',
      reportingManager: 'employees-e2e-eng-manager@example.test',
      contactNumber: `91234${String(++bulkPhone).padStart(5, '0')}`,
      ...overrides,
    });

    it('creates every valid row and isolates a bad one instead of aborting the batch', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            validRow({
              name: 'Bulk One',
              email: 'employees-e2e-bulk-1@example.test',
              personalEmail: 'employees-e2e-bulk-1-personal@example.test',
            }),
            validRow({
              name: 'Bulk Two',
              email: 'employees-e2e-eng-employee@example.test', // duplicate email — must fail in isolation
              personalEmail: 'employees-e2e-bulk-2-personal@example.test',
            }),
            validRow({
              name: 'Bulk Three',
              email: 'employees-e2e-bulk-3@example.test',
              personalEmail: 'employees-e2e-bulk-3-personal@example.test',
              department: 'Sales',
              role: 'MANAGER',
            }),
          ],
        })
        .expect(201);
      const body = res.body as {
        created: {
          employeeId: string;
          name: string;
          generatedPassword: string;
        }[];
        failed: { row: unknown; error: string }[];
      };
      expect(body.failed.map((x) => x.error)).toEqual([expect.stringMatching(/already exists/)]);
      expect(body.created.length).toBe(2);
      expect(body.failed[0].error).toMatch(/already exists/);
    });

    it('a valid row creates the employee with department/role/employeeType resolved and personalEmail stored (welcome email attempted)', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            validRow({
              name: 'Bulk Full Row',
              email: 'employees-e2e-bulk-full@example.test',
              personalEmail: 'employees-e2e-bulk-full-personal@example.test',
              department: 'engineering', // case-insensitive match
              employeeCategory: 'full-time',
              role: 'employee',
              employeeType: 'Permanent',
            }),
          ],
        })
        .expect(201);
      const body = res.body as {
        created: {
          employeeId: string;
          name: string;
          generatedPassword: string;
        }[];
        failed: { row: unknown; error: string }[];
      };
      expect(body.failed).toEqual([]);
      expect(body.created.length).toBe(1);

      const list = await request(app.getHttpServer())
        .get('/employees')
        .query({ search: 'Bulk Full Row' })
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      const emp = (
        list.body as {
          data: {
            id: string;
            departmentId: string;
            role: string;
            employeeType: string;
            employeeCategory: string;
          }[];
        }
      ).data[0];
      expect(emp.departmentId).toBe(engDepartmentId);
      expect(emp.role).toBe('EMPLOYEE');
      expect(emp.employeeType).toBe('permanent');

      const detail = await request(app.getHttpServer())
        .get(`/employees/${emp.id}`)
        .set('Authorization', `Bearer ${hrToken}`)
        .expect(200);
      expect(
        (detail.body as { personalData: { personalEmail?: string } })
          .personalData.personalEmail,
      ).toBe('employees-e2e-bulk-full-personal@example.test');
    });

    it('an unknown department name fails that row with a clear error', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            validRow({
              name: 'Bulk Bad Dept',
              email: 'employees-e2e-bulk-bad-dept@example.test',
              personalEmail:
                'employees-e2e-bulk-bad-dept-personal@example.test',
              department: 'Nonexistent Department',
            }),
          ],
        })
        .expect(201);
      const body = res.body as {
        created: {
          employeeId: string;
          name: string;
          generatedPassword: string;
        }[];
        failed: { row: unknown; error: string }[];
      };
      expect(body.created.length).toBe(0);
      expect(body.failed.length).toBe(1);
      expect(body.failed[0].error).toBe(
        'Department "Nonexistent Department" not found.',
      );
    });

    it('an invalid role value fails that row', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            validRow({
              name: 'Bulk Bad Role',
              email: 'employees-e2e-bulk-bad-role@example.test',
              personalEmail:
                'employees-e2e-bulk-bad-role-personal@example.test',
              role: 'SUPERUSER',
            }),
          ],
        })
        .expect(201);
      const body = res.body as {
        created: {
          employeeId: string;
          name: string;
          generatedPassword: string;
        }[];
        failed: { row: unknown; error: string }[];
      };
      expect(body.created.length).toBe(0);
      expect(body.failed.length).toBe(1);
      expect(body.failed[0].error).toMatch(/not valid/);
    });

    it('an invalid gender value fails that row; a valid label is case-insensitively resolved to the enum', async () => {
      const bad = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            validRow({
              name: 'Bulk Bad Gender',
              email: 'employees-e2e-bulk-bad-gender@example.test',
              personalEmail:
                'employees-e2e-bulk-bad-gender-personal@example.test',
              gender: 'Unknown',
            }),
          ],
        })
        .expect(201);
      const badBody = bad.body as { failed: { error: string }[] };
      expect(badBody.failed.length).toBe(1);
      expect(badBody.failed[0].error).toMatch(/not valid/);

      const ok = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            validRow({
              name: 'Bulk Good Gender',
              email: 'employees-e2e-bulk-good-gender@example.test',
              personalEmail:
                'employees-e2e-bulk-good-gender-personal@example.test',
              gender: 'male', // lowercase, no underscore — same as the display label
            }),
          ],
        })
        .expect(201);
      const okBody = ok.body as { created: { employeeId: string }[] };
      expect(okBody.created.length).toBe(1);
    });

    it('rejects a row missing personalEmail/department/employeeCategory/role/employeeType, same required fields as the manual form', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          rows: [
            {
              name: 'Bulk Minimal',
              email: 'employees-e2e-bulk-minimal@example.test',
            },
          ],
        })
        .expect(201);
      const body = res.body as {
        created: {
          employeeId: string;
          name: string;
          generatedPassword: string;
        }[];
        failed: { row: unknown; error: string }[];
      };
      expect(body.created.length).toBe(0);
      expect(body.failed.length).toBe(1);
      // Joining date is checked first among the shared-required fields — see
      // bulkCreate()'s validation order in employees.service.ts.
      expect(body.failed[0].error).toMatch(/Joining date/);
    });

    it('sendWelcomeEmail: true (or omitted) still attempts the welcome email for every created row, unchanged', async () => {
      const emailService = app.get(EmailService);
      const sendSpy = jest
        .spyOn(emailService, 'send')
        .mockResolvedValue({ dryRun: true });
      try {
        const res = await request(app.getHttpServer())
          .post('/employees/bulk')
          .set('Authorization', `Bearer ${hrToken}`)
          .send({
            rows: [
              validRow({
                name: 'Bulk Email On',
                email: 'employees-e2e-bulk-email-on@example.test',
                personalEmail:
                  'employees-e2e-bulk-email-on-personal@example.test',
              }),
            ],
            // omitted defaults to true, but assert the explicit value too
            sendWelcomeEmail: true,
          })
          .expect(201);
        const body = res.body as {
          created: {
            employeeId: string;
            name: string;
            generatedPassword: string;
          }[];
          failed: { row: unknown; error: string }[];
        };
        expect(body.failed).toEqual([]);
        expect(body.created.length).toBe(1);
        expect(body.created[0].generatedPassword).toEqual(expect.any(String));
        expect(body.created[0].generatedPassword.length).toBeGreaterThan(0);
        expect(sendSpy).toHaveBeenCalledTimes(1);
        expect(sendSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            to: 'employees-e2e-bulk-email-on-personal@example.test',
          }),
        );
      } finally {
        sendSpy.mockRestore();
      }
    });

    it('sendWelcomeEmail: false still creates every row and returns a usable generatedPassword, but sends no email', async () => {
      const emailService = app.get(EmailService);
      const sendSpy = jest
        .spyOn(emailService, 'send')
        .mockResolvedValue({ dryRun: true });
      try {
        const res = await request(app.getHttpServer())
          .post('/employees/bulk')
          .set('Authorization', `Bearer ${hrToken}`)
          .send({
            rows: [
              validRow({
                name: 'Bulk No Email',
                email: 'employees-e2e-bulk-no-email@example.test',
                personalEmail:
                  'employees-e2e-bulk-no-email-personal@example.test',
              }),
            ],
            sendWelcomeEmail: false,
          })
          .expect(201);
        const body = res.body as {
          created: {
            employeeId: string;
            name: string;
            generatedPassword: string;
          }[];
          failed: { row: unknown; error: string }[];
        };
        expect(body.failed).toEqual([]);
        expect(body.created.length).toBe(1);
        expect(body.created[0].name).toBe('Bulk No Email');
        expect(body.created[0].generatedPassword).toEqual(expect.any(String));
        expect(body.created[0].generatedPassword.length).toBeGreaterThan(0);
        // No welcome email attempted for this batch.
        expect(sendSpy).not.toHaveBeenCalled();

        // The returned password actually logs the employee in.
        await request(app.getHttpServer())
          .post('/auth/login')
          .send({
            email: 'employees-e2e-bulk-no-email@example.test',
            password: body.created[0].generatedPassword,
          })
          .expect(201);
      } finally {
        sendSpy.mockRestore();
      }
    });

    it('EMPLOYEE cannot bulk-create (HR/Admin-only)', async () => {
      await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${engEmployeeToken}`)
        .send({
          rows: [
            validRow({
              name: 'Nope',
              email: 'employees-e2e-bulk-nope@example.test',
              personalEmail: 'employees-e2e-bulk-nope-personal@example.test',
            }),
          ],
        })
        .expect(403);
    });

    it('rejects an empty rows array', async () => {
      await request(app.getHttpServer())
        .post('/employees/bulk')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ rows: [] })
        .expect(400);
    });
  });
});
