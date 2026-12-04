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
interface CompOffBody {
  id: string;
  employeeId: string;
  status: string;
  daysEarned: number;
  daysAvailed: number;
  employee?: { id: string; name: string; employeeId: string };
}

const PASSWORD = 'TestPass123!';

describe('Comp-Offs (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let managerToken: string;
  let managerId: string;
  let employeeToken: string;
  let employeeId: string;
  let outsideDeptEmployeeId: string;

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
      organizationName: 'Comp-Offs E2E Org',
      name: 'Founder',
      email: 'compoffs-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'compoffs-e2e-admin@example.test', password: PASSWORD });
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
        email: 'compoffs-e2e-manager@example.test',
        role: 'MANAGER',
        departmentId,
      });
    managerId = (managerCreate.body as { employee: { id: string } }).employee
      .id;
    const managerPassword = (
      managerCreate.body as { generatedPassword: string }
    ).generatedPassword;
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'compoffs-e2e-manager@example.test',
        password: managerPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Eng Employee',
        email: 'compoffs-e2e-emp@example.test',
        departmentId,
      });
    const empBody = empCreate.body as {
      employee: { id: string };
      generatedPassword: string;
    };
    employeeId = empBody.employee.id;
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'compoffs-e2e-emp@example.test',
        password: empBody.generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;

    const outsideCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Outside Employee',
        email: 'compoffs-e2e-outside@example.test',
      });
    const outsideBody = outsideCreate.body as {
      employee: { id: string };
      generatedPassword: string;
    };
    outsideDeptEmployeeId = outsideBody.employee.id;

    // Joined before the sample dates used below: a claim / comp-off / record is not accepted for a day before the
    // person joined.
    await prisma.user.updateMany({
      where: { email: { startsWith: 'compoffs-e2e-' } },
      data: { joiningDate: new Date('2020-01-01T00:00:00.000Z') },
    });
    // A manager acts only for the people who report to them, so the department's team reports to its manager here.
    for (const m of await prisma.user.findMany({ where: { role: 'MANAGER', departmentId: { not: null } } })) {
      await prisma.user.updateMany({ where: { organizationId: m.organizationId, departmentId: m.departmentId, role: 'EMPLOYEE', reportingManagerId: null }, data: { reportingManagerId: m.id } });
    }
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "comp_offs", "leave_balances", "leaves", "leave_types", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  // earn() now validates earnedForDate is a genuine weekly-off/holiday (not
  // an arbitrary past date) — walks back to the most recent Sunday
  // (Department.weeklyOffs defaults to [0], and this suite's department is
  // created with no explicit weeklyOffs), then further back by
  // `weeksAgo - 1` additional weeks, so every call still returns a real,
  // distinct, always-in-the-past off-day regardless of which day of the
  // week the suite happens to run on. `weeksAgo` replaces the old
  // `daysAgo` 1-for-1 at every call site below — different values still
  // produce different dates, which is all that mattered to begin with
  // (avoiding duplicate-claim collisions between tests).
  const pastDate = (weeksAgo = 2) => {
    const d = new Date();
    const day = d.getUTCDay();
    const daysSinceSunday = day || 7;
    d.setUTCDate(d.getUTCDate() - daysSinceSunday - (weeksAgo - 1) * 7);
    return d.toISOString().slice(0, 10);
  };

  let compOffId: string;

  it('EMPLOYEE earns a comp-off for a worked date', async () => {
    const res = await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ earnedForDate: pastDate(), reason: 'Worked the weekend' })
      .expect(201);
    const body = res.body as CompOffBody;
    expect(body.status).toBe('PENDING');
    expect(body.employeeId).toBe(employeeId);
    compOffId = body.id;
  });

  it('rejects a future earnedForDate', async () => {
    const future = new Date();
    future.setUTCDate(future.getUTCDate() + 5);
    await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ earnedForDate: future.toISOString().slice(0, 10) })
      .expect(400);
  });

  it('EMPLOYEE only sees their own comp-offs; MANAGER sees the whole department', async () => {
    const selfList = await request(app.getHttpServer())
      .get('/comp-offs')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect((selfList.body as { data: CompOffBody[] }).data).toHaveLength(1);

    const deptList = await request(app.getHttpServer())
      .get('/comp-offs')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    const deptBody = (deptList.body as { data: CompOffBody[] }).data;
    expect(deptBody.some((c) => c.id === compOffId)).toBe(true);
    expect(deptBody.find((c) => c.id === compOffId)?.employee?.id).toBe(
      deptBody.find((c) => c.id === compOffId)?.employeeId,
    );
  });

  it('MANAGER ?employeeId=self ("My Comp-Off") scopes to only their own, not the whole department', async () => {
    const res = await request(app.getHttpServer())
      .get('/comp-offs')
      .query({ employeeId: managerId })
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    const claims = (res.body as { data: CompOffBody[] }).data;
    expect(claims.every((c) => c.employeeId === managerId)).toBe(true);
    // The employee's comp-off (a different dept member) must not leak in.
    expect(claims.some((c) => c.id === compOffId)).toBe(false);
  });

  it('MANAGER ?employeeId=<dept member> narrows to just that member', async () => {
    const res = await request(app.getHttpServer())
      .get('/comp-offs')
      .query({ employeeId })
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    const claims = (res.body as { data: CompOffBody[] }).data;
    expect(claims.every((c) => c.employeeId === employeeId)).toBe(true);
    expect(claims.some((c) => c.id === compOffId)).toBe(true);
  });

  it('MANAGER ?employeeId=<outside the department> is refused, not silently widened', async () => {
    await request(app.getHttpServer())
      .get('/comp-offs')
      .query({ employeeId: outsideDeptEmployeeId })
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
  });

  it('EMPLOYEE gets 403 reviewing a comp-off', async () => {
    await request(app.getHttpServer())
      .patch(`/comp-offs/${compOffId}/review`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ decision: 'APPROVED' })
      .expect(403);
  });

  it('MANAGER approves the comp-off', async () => {
    const res = await request(app.getHttpServer())
      .patch(`/comp-offs/${compOffId}/review`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        decision: 'APPROVED',
        comments: '  Approved - worked the full day  ',
      })
      .expect(200);
    expect((res.body as CompOffBody).status).toBe('APPROVED');
    // The reviewer's note is stored (trimmed) so the employee can see why.
    expect((res.body as { decisionNote: string | null }).decisionNote).toBe(
      'Approved - worked the full day',
    );
  });

  it('rejects reviewing an already-reviewed comp-off', async () => {
    await request(app.getHttpServer())
      .patch(`/comp-offs/${compOffId}/review`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ decision: 'REJECTED' })
      .expect(400);
  });

  it('GET /comp-offs/balance reflects the approved, unconsumed comp-off', async () => {
    const res = await request(app.getHttpServer())
      .get('/comp-offs/balance')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect((res.body as { available: number }).available).toBe(1);
  });

  it('MANAGER earns a comp-off on behalf of the employee', async () => {
    // Distinct date from the earlier employee-earned comp-off (already
    // APPROVED for pastDate()) — same employee + same date would now be
    // rejected as a duplicate claim (see suite below).
    const res = await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        earnedForDate: pastDate(3),
        employeeId,
        reason: 'Manager-raised',
      })
      .expect(201);
    expect((res.body as CompOffBody).employeeId).toBe(employeeId);
  });

  it('comp-off cannot be earned for a date before the employee joined', async () => {
    const created = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'New Joiner',
        email: 'compoffs-e2e-newjoiner@example.test',
        joiningDate: pastDate(2),
      })
      .expect(201);
    const newJoinerId = (created.body as { employee: { id: string } }).employee
      .id;
    const res = await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        earnedForDate: pastDate(5),
        employeeId: newJoinerId,
        reason: 'Before joining',
      })
      .expect(400);
    expect(JSON.stringify(res.body)).toMatch(/before the joining date/);
    // On or after the joining date it works.
    await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        earnedForDate: pastDate(2),
        employeeId: newJoinerId,
        reason: 'On joining day',
      })
      .expect(201);
  });

  // Duplicate-claim guard — earn() previously had no check at all for
  // (employeeId, earnedForDate), so an employee (or a manager on their
  // behalf) could submit unlimited comp-off earn requests for the exact
  // same worked date. This suite verifies the new ConflictException guard,
  // and that it deliberately excludes REJECTED claims so a legitimate
  // resubmission after rejection still works.
  describe('duplicate-claim guard', () => {
    const dupDate = () => pastDate(10);
    let firstDupCompOffId: string;

    it('a second earn request for the same employee+date is rejected with a clean 409', async () => {
      const first = await request(app.getHttpServer())
        .post('/comp-offs')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ earnedForDate: dupDate(), reason: 'Worked Saturday' })
        .expect(201);
      expect((first.body as CompOffBody).status).toBe('PENDING');
      firstDupCompOffId = (first.body as CompOffBody).id;

      const second = await request(app.getHttpServer())
        .post('/comp-offs')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ earnedForDate: dupDate(), reason: 'Worked Saturday again?' })
        .expect(409);
      expect((second.body as { message: string }).message).toMatch(
        /already exists/i,
      );
    });

    it('resubmitting for the same date succeeds once the earlier claim was REJECTED', async () => {
      await request(app.getHttpServer())
        .patch(`/comp-offs/${firstDupCompOffId}/review`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ decision: 'REJECTED', comments: 'Wrong date, please resubmit' })
        .expect(200);

      const resubmit = await request(app.getHttpServer())
        .post('/comp-offs')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ earnedForDate: dupDate(), reason: 'Corrected resubmission' })
        .expect(201);
      expect((resubmit.body as CompOffBody).status).toBe('PENDING');
    });
  });

  // Approval-delegation wiring (same isActiveDelegate pattern as
  // LeavesService.review(), now also applied to comp-off review via
  // assertManagerScopeOrDelegate) — a delegate in a *different* department
  // than the employee should still be able to review once an active
  // delegation names them as the employee's manager's stand-in.
  describe('approval-delegation wiring', () => {
    let manager2Token: string;
    let manager2Id: string;
    let managerId: string;
    let delegatedEmployeeToken: string;

    beforeAll(async () => {
      const managerMe = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${managerToken}`)
        .expect(200);
      managerId = (managerMe.body as { id: string }).id;

      const dept2 = await request(app.getHttpServer())
        .post('/departments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Sales', code: 'SALES-DEL' });
      const dept2Id = (dept2.body as { id: string }).id;

      const m2Create = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Sales Manager',
          email: 'compoffs-e2e-manager2@example.test',
          joiningDate: '2020-01-01',
          role: 'MANAGER',
          departmentId: dept2Id,
        });
      manager2Id = (m2Create.body as { employee: { id: string } }).employee.id;
      const m2Login = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          email: 'compoffs-e2e-manager2@example.test',
          password: (m2Create.body as { generatedPassword: string })
            .generatedPassword,
        });
      manager2Token = (m2Login.body as AuthBody).accessToken;

      // A fresh employee explicitly reporting to `managerId` (in
      // Engineering), distinct from `employeeId` used above, so this
      // sub-suite's delegation checks are self-contained.
      const emp2Create = await request(app.getHttpServer())
        .post('/employees')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Delegation Test Employee',
          email: 'compoffs-e2e-emp2@example.test',
          joiningDate: '2020-01-01',
          reportingManagerId: managerId,
        });
      const emp2Login = await request(app.getHttpServer())
        .post('/auth/login')
        .send({
          email: 'compoffs-e2e-emp2@example.test',
          password: (emp2Create.body as { generatedPassword: string })
            .generatedPassword,
        });
      delegatedEmployeeToken = (emp2Login.body as AuthBody).accessToken;
    });

    it("without a delegation, manager2 (different department, not the direct manager) gets 403 reviewing the employee's comp-off", async () => {
      const earn = await request(app.getHttpServer())
        .post('/comp-offs')
        .set('Authorization', `Bearer ${delegatedEmployeeToken}`)
        .send({ earnedForDate: pastDate(), reason: 'Weekend work' })
        .expect(201);
      const coId = (earn.body as CompOffBody).id;

      await request(app.getHttpServer())
        .patch(`/comp-offs/${coId}/review`)
        .set('Authorization', `Bearer ${manager2Token}`)
        .send({ decision: 'APPROVED' })
        .expect(403);
    });

    it("with an active ApprovalDelegation from the employee's manager to manager2, manager2 CAN review the comp-off", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const tomorrow = new Date();
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);

      await request(app.getHttpServer())
        .post('/delegations')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          delegate: manager2Id,
          fromDate: today,
          toDate: tomorrow.toISOString().slice(0, 10),
        })
        .expect(201);

      // Distinct date from the earlier delegatedEmployeeToken earn above
      // (same employee) — same employee + same date would now be rejected
      // as a duplicate claim.
      const earn = await request(app.getHttpServer())
        .post('/comp-offs')
        .set('Authorization', `Bearer ${delegatedEmployeeToken}`)
        .send({ earnedForDate: pastDate(4), reason: 'Weekend work again' })
        .expect(201);
      const coId = (earn.body as CompOffBody).id;

      const review = await request(app.getHttpServer())
        .patch(`/comp-offs/${coId}/review`)
        .set('Authorization', `Bearer ${manager2Token}`)
        .send({ decision: 'APPROVED' })
        .expect(200);
      expect((review.body as CompOffBody).status).toBe('APPROVED');
    });
  });

  it('refuses a regular working day: comp-off is only for work on a weekly off or a holiday', async () => {
    // pastDate() is a Sunday (the weekly off); the Tuesday after it is an ordinary working day, already paid through
    // attendance.
    const d = new Date(`${pastDate(5)}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + 2);
    const res = await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        earnedForDate: d.toISOString().slice(0, 10),
        reason: 'Covered a release on a working day',
      })
      .expect(400);
    expect(String((res.body as { message: unknown }).message)).toContain(
      'regular working day',
    );
  });

  it('HR/Admin can withdraw an approved, unused comp-off with a reason; the employee is told', async () => {
    const created = await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ earnedForDate: pastDate(7), reason: 'Sunday release' })
      .expect(201);
    const id = (created.body as { id: string }).id;
    // Not before it is approved.
    await request(app.getHttpServer())
      .patch(`/comp-offs/${id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Mistake' })
      .expect(400);
    await request(app.getHttpServer())
      .patch(`/comp-offs/${id}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'APPROVED' })
      .expect(200);
    // A manager cannot, and a reason is required.
    await request(app.getHttpServer())
      .patch(`/comp-offs/${id}/cancel`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ reason: 'Mistake' })
      .expect(403);
    await request(app.getHttpServer())
      .patch(`/comp-offs/${id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '' })
      .expect(400);
    const res = await request(app.getHttpServer())
      .patch(`/comp-offs/${id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Approved by mistake' })
      .expect(200);
    expect((res.body as { status: string }).status).toBe('REJECTED');
    expect(
      await prisma.notification.count({
        where: { userId: employeeId, title: 'Comp-Off Withdrawn' },
      }),
    ).toBe(1);
    // Withdrawn once is enough.
    await request(app.getHttpServer())
      .patch(`/comp-offs/${id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Again' })
      .expect(400);
  });

  it('previews the days of several dates, then earns one request per date in one call', async () => {
    const sunday1 = pastDate(8);
    const sunday2 = pastDate(9);
    const monday = new Date(`${sunday1}T00:00:00.000Z`);
    monday.setUTCDate(monday.getUTCDate() + 1);
    const workingDay = monday.toISOString().slice(0, 10);

    const preview = await request(app.getHttpServer())
      .get('/comp-offs/preview')
      .query({ dates: [sunday1, sunday2, workingDay].join(',') })
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const rows = (preview.body as { dates: { date: string; ok: boolean; days: number; error: string | null }[] }).dates;
    expect(rows.find((r) => r.date === sunday1)).toMatchObject({ ok: true, days: 1 });
    expect(rows.find((r) => r.date === sunday2)).toMatchObject({ ok: true, days: 1 });
    expect(rows.find((r) => r.date === workingDay)?.ok).toBe(false);

    // The reason is required.
    await request(app.getHttpServer())
      .post('/comp-offs/bulk')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ dates: [sunday1] })
      .expect(400);

    const res = await request(app.getHttpServer())
      .post('/comp-offs/bulk')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ dates: [sunday1, sunday2, workingDay], reason: 'Weekend support' })
      .expect(201);
    const body = res.body as { created: CompOffBody[]; failed: { date: string }[] };
    expect(body.created).toHaveLength(2);
    expect(body.created.every((c) => c.status === 'PENDING' && Number(c.daysEarned) === 1)).toBe(true);
    expect(body.failed.map((f) => f.date)).toEqual([workingDay]);

    // Nothing earns: a clean 400 with the reason.
    await request(app.getHttpServer())
      .post('/comp-offs/bulk')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ dates: [workingDay], reason: 'Not a day off' })
      .expect(400);
  });
});
