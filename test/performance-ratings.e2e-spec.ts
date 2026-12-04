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
interface RatingBody {
  id: string;
  employeeId: string;
  financialYear: string;
  rating: number;
  payoutPercentage: number;
  status: string;
}

const PASSWORD = 'TestPass123!';

describe('Performance Ratings (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let managerToken: string;
  let employeeToken: string;
  let hrToken: string;
  let hrEmployeeId: string;
  let deptEmployeeId: string;
  let outsideEmployeeId: string;
  let managerId: string;
  let managedEmployeeId: string;
  let hrManagedEmployeeId: string;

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
      organizationName: 'Performance E2E Org',
      name: 'Founder',
      email: 'perf-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'perf-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;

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
        email: 'perf-e2e-manager@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
        departmentId,
      });
    managerId = (managerCreate.body as EmployeeCreateBody).employee.id;
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'perf-e2e-manager@example.test',
        password: (managerCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const deptEmpCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Dept Employee',
        email: 'perf-e2e-deptemp@example.test',
        joiningDate: '2025-01-01',
        departmentId,
      });
    deptEmployeeId = (deptEmpCreate.body as EmployeeCreateBody).employee.id;

    const outsideCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Outside Employee',
        email: 'perf-e2e-outside@example.test',
        joiningDate: '2025-01-01',
      });
    outsideEmployeeId = (outsideCreate.body as EmployeeCreateBody).employee.id;

    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'perf-e2e-outside@example.test',
        password: (outsideCreate.body as EmployeeCreateBody).generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;

    // An HR user placed in the manager's own department, so the manager
    // can submit a rating for them — used to exercise the self-approval
    // block (an HR/Admin can't approve/reject their own rating).
    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'perf-e2e-hr@example.test',
        joiningDate: '2025-01-01',
        role: 'HR',
        departmentId,
      });
    hrEmployeeId = (hrCreate.body as EmployeeCreateBody).employee.id;
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'perf-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    // An employee with a genuine MANAGER-role reportingManager — the
    // no-override rule (ADMIN/HR can no longer originate a rating
    // directly once a real manager is assigned) only applies to this one.
    const managedCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Managed Employee',
        email: 'perf-e2e-managed@example.test',
        joiningDate: '2025-01-01',
        departmentId,
        reportingManagerId: managerId,
      });
    managedEmployeeId = (managedCreate.body as EmployeeCreateBody).employee.id;

    // An employee whose reportingManagerId points to an HR-role user, not
    // a MANAGER — this org-chart shape (common for a small team with no
    // dedicated MANAGER role in use) must NOT trigger the no-override
    // block; ADMIN/HR direct-rate-and-auto-approve stays available since
    // there's no genuine manager to defer to.
    const hrManagedCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Managed Employee',
        email: 'perf-e2e-hrmanaged@example.test',
        joiningDate: '2025-01-01',
        reportingManagerId: hrEmployeeId,
      });
    hrManagedEmployeeId = (hrManagedCreate.body as EmployeeCreateBody).employee
      .id;
    // A manager acts only for the people who report to them, so the department's team reports to its manager here.
    for (const m of await prisma.user.findMany({ where: { role: 'MANAGER', departmentId: { not: null } } })) {
      await prisma.user.updateMany({ where: { organizationId: m.organizationId, departmentId: m.departmentId, role: 'EMPLOYEE', reportingManagerId: null }, data: { reportingManagerId: m.id } });
    }
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "performance_ratings", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('EMPLOYEE can list only their own APPROVED ratings — query params cannot widen this', async () => {
    const res = await request(app.getHttpServer())
      .get('/performance-ratings')
      .set('Authorization', `Bearer ${employeeToken}`)
      // Both should be silently ignored: no APPROVED rating exists yet
      // for this employee at this point in the suite, and employeeId/
      // status must never let an EMPLOYEE see another employee's row or
      // a SUBMITTED (not yet published) one.
      .query({ employeeId: deptEmployeeId, status: 'SUBMITTED' })
      .expect(200);
    const rows = (res.body as { data: RatingBody[] }).data;
    expect(rows.every((r) => r.employeeId === outsideEmployeeId)).toBe(true);
    expect(rows.length).toBe(0);
  });

  it('EMPLOYEE gets 403 creating/upserting a rating', async () => {
    await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        employeeId: outsideEmployeeId,
        financialYear: '2026-27',
        rating: 5,
      })
      .expect(403);
  });

  it('rejects an out-of-range rating and payoutPercentage', async () => {
    await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        employeeId: outsideEmployeeId,
        financialYear: '2026-27',
        rating: 6,
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        employeeId: outsideEmployeeId,
        financialYear: '2026-27',
        rating: 3,
        payoutPercentage: 250,
      })
      .expect(400);
  });

  it('MANAGER gets 403 rating an employee outside their department', async () => {
    await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        employeeId: outsideEmployeeId,
        financialYear: '2026-27',
        rating: 4,
      })
      .expect(403);
  });

  it('MANAGER rates an employee in their own department; the payout follows the rating (4 -> 75%)', async () => {
    const res = await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ employeeId: deptEmployeeId, financialYear: '2026-27', rating: 4 })
      .expect(201);
    const body = res.body as RatingBody;
    expect(body.rating).toBe(4);
    expect(body.payoutPercentage).toBe(75);
  });

  it('upsert by (employee, financialYear) updates rather than duplicates', async () => {
    // Deliberately uses outsideEmployeeId, not deptEmployeeId — the
    // previous test just left a SUBMITTED (not yet approved) rating on
    // deptEmployeeId for this same financialYear, and ADMIN upserting
    // over that would now correctly 403 under the no-override rule (see
    // the "no-override" describe block below) rather than silently
    // overwrite it. outsideEmployeeId has no reportingManagerId, so
    // ADMIN's direct-upsert-and-auto-approve path stays open for it,
    // same as before — this test is purely about the upsert-by-composite-
    // key behavior, not the no-override rule.
    await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        employeeId: outsideEmployeeId,
        financialYear: '2026-27',
        rating: 5,
        payoutPercentage: 150,
      })
      .expect(201);

    const count = await prisma.performanceRating.count({
      where: { employeeId: outsideEmployeeId, financialYear: '2026-27' },
    });
    expect(count).toBe(1);

    const row = await prisma.performanceRating.findFirst({
      where: { employeeId: outsideEmployeeId, financialYear: '2026-27' },
    });
    expect(row?.rating).toBe(5);
    // A payout sent with the rating is not used: 5 earns 100%.
    expect(row?.payoutPercentage).toBe(100);
  });

  it('every rating carries its fixed payout: 1 -> 0%, 2 -> 25%, 3 -> 50%, 4 -> 75%, 5 -> 100%', async () => {
    const expected: Record<number, number> = {
      1: 0,
      2: 25,
      3: 50,
      4: 75,
      5: 100,
    };
    for (const rating of [1, 2, 3, 4, 5]) {
      const res = await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          employeeId: outsideEmployeeId,
          financialYear: '2026-27',
          rating,
          payoutPercentage: 100,
        })
        .expect(201);
      expect((res.body as RatingBody).payoutPercentage).toBe(expected[rating]);
    }
    // Leave the row as the next tests expect it (5, published).
  });

  it('EMPLOYEE now sees their own just-published (APPROVED) rating', async () => {
    const res = await request(app.getHttpServer())
      .get('/performance-ratings')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const rows = (res.body as { data: RatingBody[] }).data;
    expect(rows).toHaveLength(1);
    expect(rows[0].employeeId).toBe(outsideEmployeeId);
    expect(rows[0].rating).toBe(5);
  });

  it("MANAGER's GET is scoped to their own department", async () => {
    await request(app.getHttpServer())
      .post('/performance-ratings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        employeeId: outsideEmployeeId,
        financialYear: '2026-27',
        rating: 2,
      })
      .expect(201);

    const res = await request(app.getHttpServer())
      .get('/performance-ratings')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    const rows = (res.body as { data: RatingBody[] }).data;
    expect(rows.some((r) => r.employeeId === deptEmployeeId)).toBe(true);
    expect(rows.every((r) => r.employeeId !== outsideEmployeeId)).toBe(true);
  });

  describe('Manager-submits -> HR-approves workflow', () => {
    it('MANAGER upsert leaves status SUBMITTED and does not notify the employee', async () => {
      const before = await prisma.notification.count({
        where: { userId: deptEmployeeId },
      });

      const res = await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          employeeId: deptEmployeeId,
          financialYear: '2025-26',
          rating: 3,
        })
        .expect(201);
      const body = res.body as RatingBody;
      expect(body.status).toBe('SUBMITTED');

      const after = await prisma.notification.count({
        where: { userId: deptEmployeeId },
      });
      expect(after).toBe(before);
    });

    it('ADMIN/HR upsert publishes instantly as APPROVED and does notify', async () => {
      const before = await prisma.notification.count({
        where: { userId: outsideEmployeeId },
      });

      const res = await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          employeeId: outsideEmployeeId,
          financialYear: '2025-26',
          rating: 4,
        })
        .expect(201);
      const body = res.body as RatingBody;
      expect(body.status).toBe('APPROVED');

      const after = await prisma.notification.count({
        where: { userId: outsideEmployeeId },
      });
      expect(after).toBe(before + 1);
    });

    it('MANAGER is forbidden from calling approve/reject', async () => {
      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: deptEmployeeId, financialYear: '2025-26' },
      });
      await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/approve`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({})
        .expect(403);
    });

    it('HR/Admin approve() sets APPROVED, stamps approvedBy/approvedAt, and does notify', async () => {
      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: deptEmployeeId, financialYear: '2025-26' },
      });
      expect(rating.status).toBe('SUBMITTED');

      const before = await prisma.notification.count({
        where: { userId: deptEmployeeId },
      });

      const res = await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ rating: 5 })
        .expect(200);
      const body = res.body as RatingBody;
      expect(body.status).toBe('APPROVED');
      expect(body.rating).toBe(5); // optional override applied

      const after = await prisma.notification.count({
        where: { userId: deptEmployeeId },
      });
      expect(after).toBe(before + 1);

      const updated = await prisma.performanceRating.findFirstOrThrow({
        where: { id: rating.id },
      });
      expect(updated.approvedById).toBeTruthy();
      expect(updated.approvedAt).toBeTruthy();
    });

    it('approve() on an already-approved row is rejected', async () => {
      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: deptEmployeeId, financialYear: '2025-26' },
      });
      await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({})
        .expect(400);
    });

    it('reject() sets REJECTED and does not notify', async () => {
      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          employeeId: deptEmployeeId,
          financialYear: '2024-25',
          rating: 2,
        })
        .expect(201);
      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: deptEmployeeId, financialYear: '2024-25' },
      });

      const before = await prisma.notification.count({
        where: { userId: deptEmployeeId },
      });

      const res = await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Needs more evidence' })
        .expect(200);
      expect((res.body as RatingBody).status).toBe('REJECTED');

      const after = await prisma.notification.count({
        where: { userId: deptEmployeeId },
      });
      expect(after).toBe(before);
    });

    it('reject() on an already-rejected row is rejected', async () => {
      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: deptEmployeeId, financialYear: '2024-25' },
      });
      await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({})
        .expect(400);
    });

    it('self-approval is blocked: an HR/Admin cannot approve/reject their own rating', async () => {
      await prisma.user.update({ where: { id: hrEmployeeId }, data: { reportingManagerId: managerId } });
      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          employeeId: hrEmployeeId,
          financialYear: '2025-26',
          rating: 3,
        })
        .expect(201);
      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: hrEmployeeId, financialYear: '2025-26' },
      });

      await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/approve`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({})
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/reject`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ reason: 'Not my call' })
        .expect(403);
    });
  });

  describe('ADMIN/HR may rate an employee who has a manager', () => {
    it('ADMIN can rate an employee whose reportingManager is a MANAGER', async () => {
      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          employeeId: managedEmployeeId,
          financialYear: '2022-23',
          rating: 4,
        })
        .expect(201);
    });

    it('HR can change that rating', async () => {
      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          employeeId: managedEmployeeId,
          financialYear: '2022-23',
          rating: 4,
        })
        .expect(201);
    });

    it("the assigned MANAGER can still submit, and HR can still approve it (no override doesn't mean no HR involvement)", async () => {
      const submitRes = await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          employeeId: managedEmployeeId,
          financialYear: '2023-24',
          rating: 4,
        })
        .expect(201);
      expect((submitRes.body as RatingBody).status).toBe('SUBMITTED');

      const rating = await prisma.performanceRating.findFirstOrThrow({
        where: { employeeId: managedEmployeeId, financialYear: '2023-24' },
      });
      const approveRes = await request(app.getHttpServer())
        .patch(`/performance-ratings/${rating.id}/approve`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({})
        .expect(200);
      expect((approveRes.body as RatingBody).status).toBe('APPROVED');
    });

    it('an employee whose reportingManager is HR (not MANAGER) has no genuine manager, so ADMIN/HR direct-rate still works', async () => {
      const res = await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${hrToken}`)
        .send({
          employeeId: hrManagedEmployeeId,
          financialYear: '2023-24',
          rating: 5,
        })
        .expect(201);
      expect((res.body as RatingBody).status).toBe('APPROVED');
    });
  });

  describe('manager scoping beyond department', () => {
    it('MANAGER rates a cross-department reportee and sees them listed; self-rating and unrelated manager blocked', async () => {
      const other = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Cross Reportee',
          email: 'perf-e2e-cross@example.test',
          joiningDate: '2025-01-01',
          reportingManagerId: managerId,
        });
      const crossId = (other.body as EmployeeCreateBody).employee.id;
      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ employeeId: crossId, financialYear: '2026-27', rating: 3 })
        .expect(201);
      const list = await request(app.getHttpServer())
        .get('/performance-ratings')
        .query({ employeeId: crossId })
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      expect(
        (list.body as { data: RatingBody[] }).data.map((r) => r.employeeId),
      ).toContain(crossId);

      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ employeeId: managerId, financialYear: '2026-27', rating: 5 })
        .expect(403);

      const dept2 = await request(app.getHttpServer())
        .post('/departments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Sales', code: 'SLS' });
      const m2 = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Other Manager',
          email: 'perf-e2e-mgr2@example.test',
          joiningDate: '2025-01-01',
          role: 'MANAGER',
          departmentId: (dept2.body as { id: string }).id,
        });
      const login2 = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          email: 'perf-e2e-mgr2@example.test',
          password: (m2.body as EmployeeCreateBody).generatedPassword,
        });
      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${(login2.body as AuthBody).accessToken}`)
        .send({ employeeId: crossId, financialYear: '2026-27', rating: 2 })
        .expect(403);
    });

    // Regression: a departmentless MANAGER's OR-branch `departmentId: null`
    // matched every unassigned employee (list), and `null !== null` was
    // false so they could rate any unassigned employee too.
    it("a departmentless MANAGER can neither list nor rate another manager's unassigned reportee", async () => {
      const cross = await prisma.user.findFirstOrThrow({
        where: { email: 'perf-e2e-cross@example.test' },
      });
      expect(cross.departmentId).toBeNull();

      const m3 = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Unassigned Manager',
          email: 'perf-e2e-mgr-nodept@example.test',
          joiningDate: '2025-01-01',
          role: 'MANAGER',
        })
        .expect(201);
      const login3 = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          email: 'perf-e2e-mgr-nodept@example.test',
          password: (m3.body as EmployeeCreateBody).generatedPassword,
        });
      const token3 = (login3.body as AuthBody).accessToken;

      const list = await request(app.getHttpServer())
        .get('/performance-ratings')
        .set('Authorization', `Bearer ${token3}`)
        .expect(200);
      expect(
        (list.body as { data: RatingBody[] }).data.map((r) => r.employeeId),
      ).not.toContain(cross.id);

      await request(app.getHttpServer())
        .post('/performance-ratings')
        .set('Authorization', `Bearer ${token3}`)
        .send({ employeeId: cross.id, financialYear: '2026-27', rating: 1 })
        .expect(403);
    });
  });
});
