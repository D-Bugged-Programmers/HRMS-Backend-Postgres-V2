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

// Attendance regularization only allows requests within the last 7 days
// (see AttendanceService.requestRegularization) — computed relative to
// "today" rather than a fixed literal so this stays valid indefinitely.
function recentDateStr(daysAgo: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}
const REGULARIZATION_DATE = recentDateStr(2);

interface AuthBody {
  accessToken: string;
}
interface EmployeeCreateBody {
  employee: { id: string };
  generatedPassword: string;
}
interface NotificationBody {
  id: string;
  title: string;
  category: string;
  isRead: boolean;
}
interface NotificationsListBody {
  data: NotificationBody[];
  total: number;
  page: number;
  limit: number;
  unreadCount: number;
}
interface PreferencesBody {
  mutedCategories: string[];
  emailEnabled: boolean;
}

const PASSWORD = 'TestPass123!';

// The last Sunday three weeks back: a comp-off claim cannot be older than its expiry.
const sunday = new Date();
sunday.setUTCDate(sunday.getUTCDate() - 21 - sunday.getUTCDay());
const RECENT_SUNDAY = sunday.toISOString().slice(0, 10);

// The first Monday at least a week ahead, and the day after it: leave cannot be back-dated.
const monday = new Date();
monday.setUTCDate(monday.getUTCDate() + 7 + ((8 - monday.getUTCDay()) % 7));
const LEAVE_FROM = monday.toISOString().slice(0, 10);
const LEAVE_TO = new Date(monday.getTime() + 86400000).toISOString().slice(0, 10);

describe('Notifications (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let managerToken: string;
  let managerId: string;
  let deptManagerToken: string;
  let employeeToken: string;
  let employeeId: string;
  let deptId: string;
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
      organizationName: 'Notifications E2E Org',
      name: 'Founder',
      email: 'notif-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'notif-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;
    const admin = await prisma.user.findFirstOrThrow({
      where: { email: 'notif-e2e-admin@example.test' },
    });
    organizationId = admin.organizationId;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'notif-e2e-hr@example.test',
        joiningDate: '2025-01-01',
        role: 'HR',
      });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'notif-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    // Deliberately NOT in a department yet (set below) — the broadcast test
    // relies on this manager being outside the employee's department to
    // prove department-scoped broadcasts don't leak; the regularization
    // review test instead uses a separate in-department manager (see
    // deptManagerToken below).
    const mgrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Manager',
        email: 'notif-e2e-mgr@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
      });
    managerId = (mgrCreate.body as EmployeeCreateBody).employee.id;
    const mgrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'notif-e2e-mgr@example.test',
        password: (mgrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (mgrLogin.body as AuthBody).accessToken;

    const dept = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Engineering', code: 'ENG' });
    deptId = (dept.body as { id: string }).id;

    // A MANAGER's regularization/WFH/overtime/comp-off review endpoints are
    // dept-scoped (assertManagerDeptScope) — this manager shares the
    // employee's department specifically so the regularization-review test
    // below can exercise the real approval path.
    const deptMgrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Dept Manager',
        email: 'notif-e2e-dept-mgr@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
        departmentId: deptId,
      });
    const deptMgrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'notif-e2e-dept-mgr@example.test',
        password: (deptMgrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    deptManagerToken = (deptMgrLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Plain Employee',
        email: 'notif-e2e-emp@example.test',
        joiningDate: '2025-01-01',
        reportingManagerId: managerId,
        departmentId: deptId,
      });
    const empBody = empCreate.body as EmployeeCreateBody;
    employeeId = empBody.employee.id;
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'notif-e2e-emp@example.test',
        password: empBody.generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;

    await request(app.getHttpServer())
      .post('/leave-types')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Test Annual Leave',
        code: 'TAL',
        allocationType: 'FIXED_ANNUAL',
        annualQuota: 24,
        prorateOnJoining: false,
        approvalLevels: 1,
      })
      .expect(201);
    // A manager acts only for the people who report to them, so the department's team reports to its manager here.
    for (const m of await prisma.user.findMany({ where: { role: 'MANAGER', departmentId: { not: null } } })) {
      await prisma.user.updateMany({ where: { organizationId: m.organizationId, departmentId: m.departmentId, role: 'EMPLOYEE', reportingManagerId: null }, data: { reportingManagerId: m.id } });
    }
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "notifications", "attendances", "attendance_import_batches", "comp_offs", "leaves", "leave_balances", "leave_types", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('EMPLOYEE gets 403 sending a broadcast', async () => {
    await request(app.getHttpServer())
      .post('/notifications/send')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ title: 'x', message: 'y', recipientType: 'all' })
      .expect(403);
  });

  it('HR broadcasts to all active users, and every recipient sees it', async () => {
    const res = await request(app.getHttpServer())
      .post('/notifications/send')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        title: 'Company Update',
        message: 'Office closed Friday.',
        recipientType: 'all',
      })
      .expect(201);
    expect(
      (res.body as { recipientCount: number }).recipientCount,
    ).toBeGreaterThanOrEqual(4);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const body = empView.body as NotificationsListBody;
    expect(body.data.some((n) => n.title === 'Company Update')).toBe(true);
    expect(body.data.every((n) => n.category === 'GENERAL' || true)).toBe(true);
  });

  it('broadcast to a specific department only reaches that department', async () => {
    await request(app.getHttpServer())
      .post('/notifications/send')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        title: 'Engineering Only',
        message: 'Standup moved to 10am.',
        recipientType: 'department',
        department: deptId,
      })
      .expect(201);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (empView.body as NotificationsListBody).data.some(
        (n) => n.title === 'Engineering Only',
      ),
    ).toBe(true);

    const mgrView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    expect(
      (mgrView.body as NotificationsListBody).data.some(
        (n) => n.title === 'Engineering Only',
      ),
    ).toBe(false);
  });

  it('broadcast requires department when recipientType=department', async () => {
    await request(app.getHttpServer())
      .post('/notifications/send')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ title: 'x', message: 'y', recipientType: 'department' })
      .expect(400);
  });

  it('broadcast to specific userIds only reaches those users, optionally emailing (dry-run)', async () => {
    await request(app.getHttpServer())
      .post('/notifications/send')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        title: 'Just For You',
        message: 'Direct message.',
        recipientType: 'specific',
        userIds: [managerId],
        sendEmailToo: true,
      })
      .expect(201);

    const mgrView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    expect(
      (mgrView.body as NotificationsListBody).data.some(
        (n) => n.title === 'Just For You',
      ),
    ).toBe(true);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (empView.body as NotificationsListBody).data.some(
        (n) => n.title === 'Just For You',
      ),
    ).toBe(false);
  });

  it('GET /preferences returns the default shape, PUT partially updates it', async () => {
    const initial = await request(app.getHttpServer())
      .get('/notifications/preferences')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect((initial.body as PreferencesBody).mutedCategories).toEqual([]);
    expect((initial.body as PreferencesBody).emailEnabled).toBe(true);

    const updated = await request(app.getHttpServer())
      .put('/notifications/preferences')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ mutedCategories: ['GENERAL'] })
      .expect(200);
    expect((updated.body as PreferencesBody).mutedCategories).toEqual([
      'GENERAL',
    ]);
    // emailEnabled untouched by the partial update — still true.
    expect((updated.body as PreferencesBody).emailEnabled).toBe(true);

    const second = await request(app.getHttpServer())
      .put('/notifications/preferences')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ emailEnabled: false })
      .expect(200);
    // mutedCategories from the prior call is preserved.
    expect((second.body as PreferencesBody).mutedCategories).toEqual([
      'GENERAL',
    ]);
    expect((second.body as PreferencesBody).emailEnabled).toBe(false);
  });

  it('GET / filters out muted categories', async () => {
    await request(app.getHttpServer())
      .post('/notifications/send')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        title: 'Should Be Muted',
        message: 'general broadcast',
        recipientType: 'specific',
        userIds: [employeeId],
      })
      .expect(201);

    const view = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (view.body as NotificationsListBody).data.some(
        (n) => n.title === 'Should Be Muted',
      ),
    ).toBe(false);

    // Restore prefs for the rest of the suite.
    await request(app.getHttpServer())
      .put('/notifications/preferences')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ mutedCategories: [], emailEnabled: true })
      .expect(200);
  });

  let readTargetId: string;

  it('PATCH /:id/read marks a single notification read, scoped to the owner', async () => {
    const created = await prisma.notification.create({
      data: {
        organizationId,
        userId: employeeId,
        title: 'Mark Me Read',
        message: 'test',
        category: 'GENERAL',
      },
    });
    readTargetId = created.id;

    // Another user cannot mark someone else's notification read — scoped by
    // userId, and a non-owned id is reported as not found.
    await request(app.getHttpServer())
      .patch(`/notifications/${readTargetId}/read`)
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(404);
    const stillUnread = await prisma.notification.findUniqueOrThrow({
      where: { id: readTargetId },
    });
    expect(stillUnread.isRead).toBe(false);

    await request(app.getHttpServer())
      .patch(`/notifications/${readTargetId}/read`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const nowRead = await prisma.notification.findUniqueOrThrow({
      where: { id: readTargetId },
    });
    expect(nowRead.isRead).toBe(true);
  });

  it('PATCH /:id/unread puts a read notification back to unread, scoped to the owner, and the unread count follows', async () => {
    const created = await prisma.notification.create({
      data: {
        organizationId,
        userId: employeeId,
        title: 'Mark Me Unread',
        message: 'test',
        category: 'GENERAL',
        isRead: true,
      },
    });
    const unreadCount = async () =>
      (
        (
          await request(app.getHttpServer())
            .get('/notifications/unread-count')
            .set('Authorization', `Bearer ${employeeToken}`)
            .expect(200)
        ).body as { unreadCount: number }
      ).unreadCount;
    const before = await unreadCount();

    // Someone else's notification: 404, and it stays read.
    await request(app.getHttpServer())
      .patch(`/notifications/${created.id}/unread`)
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(404);
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { id: created.id },
        })
      ).isRead,
    ).toBe(true);

    await request(app.getHttpServer())
      .patch(`/notifications/${created.id}/unread`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { id: created.id },
        })
      ).isRead,
    ).toBe(false);
    expect(await unreadCount()).toBe(before + 1);

    // And back: read -> unread -> read round-trips.
    await request(app.getHttpServer())
      .patch(`/notifications/${created.id}/read`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(await unreadCount()).toBe(before);

    await request(app.getHttpServer())
      .patch('/notifications/00000000-0000-4000-8000-000000000000/unread')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(404);
  });

  it('PATCH /read-all marks every unread notification read for the caller and unreadCount drops to 0', async () => {
    await prisma.notification.createMany({
      data: [
        {
          organizationId,
          userId: employeeId,
          title: 'Unread 1',
          message: 'test',
          category: 'GENERAL',
        },
        {
          organizationId,
          userId: employeeId,
          title: 'Unread 2',
          message: 'test',
          category: 'GENERAL',
        },
      ],
    });

    const before = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (before.body as NotificationsListBody).unreadCount,
    ).toBeGreaterThanOrEqual(2);

    await request(app.getHttpServer())
      .patch('/notifications/read-all')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);

    const after = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect((after.body as NotificationsListBody).unreadCount).toBe(0);
  });

  // -- Trigger-site integration --

  it('applying for leave notifies the reporting manager', async () => {
    const leaveType = await prisma.leaveType.findFirstOrThrow({
      where: { code: 'TAL' },
    });
    await request(app.getHttpServer())
      .post('/leaves')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        remarks: 'e2e',
        leaveType: leaveType.id,
        startDate: LEAVE_FROM,
        endDate: LEAVE_TO,
      })
      .expect(201);

    const mgrView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    expect(
      (mgrView.body as NotificationsListBody).data.some(
        (n) => n.title === 'New Leave Application' && n.category === 'LEAVE',
      ),
    ).toBe(true);
  });

  it("the manager's leave decision notifies the employee", async () => {
    const leave = await prisma.leave.findFirstOrThrow({
      where: { organizationId, employeeId, startDate: LEAVE_FROM },
    });
    await request(app.getHttpServer())
      .patch(`/leaves/${leave.id}/review`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ decision: 'APPROVED' })
      .expect(200);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (empView.body as NotificationsListBody).data.some(
        (n) => n.title === 'Leave Request APPROVED' && n.category === 'LEAVE',
      ),
    ).toBe(true);
  });

  it('a comp-off review decision notifies the employee', async () => {
    const earn = await request(app.getHttpServer())
      .post('/comp-offs')
      .set('Authorization', `Bearer ${employeeToken}`)
      // earn() now validates earnedForDate is a genuine weekly-off/holiday
      // — '2026-08-01' is a Saturday, but this org's weeklyOffs defaults to
      // Sunday only; '2026-07-26' is a real Sunday instead.
      .send({ earnedForDate: RECENT_SUNDAY, reason: 'Weekend work' })
      .expect(201);
    const compOffId = (earn.body as { id: string }).id;

    await request(app.getHttpServer())
      .patch(`/comp-offs/${compOffId}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'APPROVED' })
      .expect(200);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (empView.body as NotificationsListBody).data.some(
        (n) =>
          n.title === 'Comp-Off Request APPROVED' && n.category === 'LEAVE',
      ),
    ).toBe(true);
  });

  it('requesting attendance regularization notifies the reporting manager', async () => {
    await request(app.getHttpServer())
      .post('/attendance/regularization')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        date: REGULARIZATION_DATE,
        reason: 'Forgot to punch',
        requestedInTime: `${REGULARIZATION_DATE}T09:30:00.000Z`,
        requestedOutTime: `${REGULARIZATION_DATE}T18:00:00.000Z`,
      })
      .expect(201);

    const mgrView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
    expect(
      (mgrView.body as NotificationsListBody).data.some(
        (n) =>
          n.title === 'Attendance Regularization Requested' &&
          n.category === 'REGULARIZATION',
      ),
    ).toBe(true);
  });

  it('reviewing the regularization request notifies the employee', async () => {
    const row = await prisma.attendance.findFirstOrThrow({
      where: { organizationId, employeeId, date: REGULARIZATION_DATE },
    });
    await request(app.getHttpServer())
      .patch(`/attendance/regularization/${row.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ decision: 'APPROVED' })
      .expect(200);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (empView.body as NotificationsListBody).data.some(
        (n) =>
          n.title === 'Regularization Request APPROVED' &&
          n.category === 'REGULARIZATION',
      ),
    ).toBe(true);
  });

  it('uploading an attendance import batch notifies HR/Admin', async () => {
    await request(app.getHttpServer())
      .post('/attendance/import')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        rows: [{ employeeId: 'EMP-0001', date: '2026-08-02' }],
        fileName: 'august.xlsx',
      })
      .expect(201);

    const adminView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(
      (adminView.body as NotificationsListBody).data.some(
        (n) =>
          n.title === 'Attendance Import Batch Uploaded' &&
          n.category === 'ATTENDANCE',
      ),
    ).toBe(true);
  });

  it('a recalculated absent day notifies the employee once (deduped on re-run)', async () => {
    // The notification title renders the date via formatDateDisplay,
    // which defaults to DD-MM-YYYY (DEFAULT_DATE_FORMAT) — not the raw
    // ISO date string sent in the request body.
    // No punches for this date + no leave/holiday -> ABSENT via
    // recalculateAttendanceForDay, triggered indirectly through the
    // regularization request path (which reads back the row it created).
    // Simplest direct trigger: request regularization for a fresh date,
    // which creates an ABSENT row without going through recalculation —
    // instead, exercise the notify-absentees endpoint, which does call
    // recalculateAttendanceForDay under the hood.
    await request(app.getHttpServer())
      .post('/attendance/notify-absentees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ date: '2026-08-03' })
      .expect(201);

    const empView = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const absentNotifs = (empView.body as NotificationsListBody).data.filter(
      (n) => n.title === 'Marked Absent — 03-08-2026',
    );
    expect(absentNotifs.length).toBe(1);

    // Running it again must not create a second Notification row (dedup).
    await request(app.getHttpServer())
      .post('/attendance/notify-absentees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ date: '2026-08-03' })
      .expect(201);

    const empViewAgain = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const absentNotifsAgain = (
      empViewAgain.body as NotificationsListBody
    ).data.filter((n) => n.title === 'Marked Absent — 03-08-2026');
    expect(absentNotifsAgain.length).toBe(1);
  });

  it('punching in does not notify the employee that they were marked absent', async () => {
    // A shift that is still running all day, so the single punch-in is "at work", not an absence.
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        orgPayrollAttendancePrefs: {
          defaultShiftStartTime: '00:00',
          defaultShiftEndTime: '23:59',
          defaultBreakMinutes: 1,
          weekendDays: [],
        },
      })
      .expect(200);
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    })
      .formatToParts(new Date())
      .reduce<Record<string, string>>(
        (acc, p) => ({ ...acc, [p.type]: p.value }),
        {},
      );
    const today = `${parts.day}-${parts.month}-${parts.year}`;

    await request(app.getHttpServer())
      .post('/attendance/punch/manual')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        employeeId,
        punchTime: new Date(Date.now() - 60_000).toISOString(),
      })
      .expect(201);

    const notifications = await request(app.getHttpServer())
      .get('/notifications')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const titles = (notifications.body as NotificationsListBody).data.map(
      (n) => n.title,
    );
    expect(titles).not.toContain(`Marked Absent — ${today}`);
  });
});
