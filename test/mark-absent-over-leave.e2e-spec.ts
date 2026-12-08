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
import * as bcrypt from 'bcrypt';

const PASSWORD = 'TestPass123!';

// The last Monday at least a week back, and the days after it.
const monday = (() => {
  const d = new Date(Date.now() - 21 * 86400000);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() - 1);
  return d;
})();
const day = (n: number) => new Date(monday.getTime() + n * 86400000).toISOString().slice(0, 10);

// What HR records by hand or uploads replaces approved leave (the day goes back to the balance); Absent also drops
// Work From Home.
describe('Marking Absent over leave and Work From Home (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;
  let organizationId: string;
  let employeeId: string;
  let leaveTypeId: string;
  let balanceId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const server = app.getHttpServer();
    const email = `ma-admin-${Date.now()}@example.test`;
    await request(server).post('/auth/register').send({ organizationName: `Mark Absent ${Date.now()}`, name: 'Founder', email, password: PASSWORD });
    token = ((await request(server).post('/auth/login').send({ email, password: PASSWORD })).body as { accessToken: string }).accessToken;
    organizationId = (await prisma.user.findFirstOrThrow({ where: { email } })).organizationId;
    const made = await request(server)
      .post('/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Marked Person', email: `ma-emp-${Date.now()}@example.test`, joiningDate: day(0) })
      .expect(201);
    employeeId = (made.body as { employee: { id: string } }).employee.id;
    const type = await prisma.leaveType.findFirstOrThrow({ where: { organizationId, code: 'CL' } });
    leaveTypeId = type.id;
    const year = Number(day(0).slice(0, 4));
    const where = { organizationId, employeeId, leaveTypeId, year };
    const balance = (await prisma.leaveBalance.findFirst({ where })) ?? (await prisma.leaveBalance.create({ data: where }));
    balanceId = balance.id;
    await prisma.leaveBalance.update({ where: { id: balanceId }, data: { credited: 10, availed: 3 } });
    await prisma.leave.create({ data: { organizationId, employeeId, leaveTypeId, startDate: day(0), endDate: day(2), totalDays: 3, status: 'APPROVED' } });
    await prisma.attendance.create({ data: { organizationId, employeeId, date: day(3), status: 'PRESENT', workArrangement: 'WFH', workArrangementStatus: 'APPROVED' } });
  });

  afterAll(async () => {
    await app.close();
  });

  const mark = (dates: string[]) =>
    request(app.getHttpServer())
      .post('/attendance/punch/manual/absent')
      .set('Authorization', `Bearer ${token}`)
      .send({ employeeIds: [employeeId], dates, reason: 'Was not at work' })
      .expect(201);
  const leaves = () => prisma.leave.findMany({ where: { organizationId, employeeId }, orderBy: { startDate: 'asc' } });
  const availed = async () => (await prisma.leaveBalance.findFirstOrThrow({ where: { id: balanceId, organizationId } })).availed;
  const rowOn = (date: string) => prisma.attendance.findFirstOrThrow({ where: { organizationId, employeeId, date } });

  it('takes only the marked day off the leave, splitting it, and gives it back', async () => {
    const res = await mark([day(1)]);
    expect(res.body).toMatchObject({ succeeded: 1, failed: 0 });
    expect((await leaves()).map((l) => [l.startDate, l.endDate, l.totalDays, l.status])).toEqual([
      [day(0), day(0), 1, 'APPROVED'],
      [day(2), day(2), 1, 'APPROVED'],
    ]);
    expect(await availed()).toBe(2);
    expect((await rowOn(day(1))).status).toBe('ABSENT');
  });

  it('cancels the rest when every remaining day is marked, and drops Work From Home', async () => {
    const res = await mark([day(0), day(2), day(3)]);
    expect(res.body).toMatchObject({ succeeded: 3, failed: 0 });
    expect((await leaves()).every((l) => l.status === 'CANCELLED')).toBe(true);
    expect(await availed()).toBe(0);
    for (const n of [0, 2, 3]) expect((await rowOn(day(n))).status).toBe('ABSENT');
    expect(await rowOn(day(3))).toMatchObject({ workArrangement: 'OFFICE', workArrangementStatus: 'NONE' });
  });

  const giveLeave = async (from: number, to: number, totalDays: number, isHalfDay = false) => {
    await prisma.leaveBalance.update({ where: { id: balanceId, organizationId }, data: { availed: totalDays } });
    await prisma.leave.create({ data: { organizationId, employeeId, leaveTypeId, startDate: day(from), endDate: day(to), totalDays, isHalfDay, status: 'APPROVED' } });
  };
  const live = async () => (await leaves()).filter((l) => l.status === 'APPROVED');

  it('manual Present and Half day replace the leave on those days', async () => {
    await giveLeave(7, 9, 3);
    const res = await request(app.getHttpServer())
      .post('/attendance/punch/manual/bulk')
      .set('Authorization', `Bearer ${token}`)
      .send({ employeeIds: [employeeId], punches: [{ date: day(7) }, { date: day(8), halfDay: true }] })
      .expect(201);
    expect(res.body).toMatchObject({ succeeded: 2, failed: 0 });
    expect((await live()).map((l) => [l.startDate, l.endDate, l.totalDays])).toEqual([[day(9), day(9), 1]]);
    expect(await availed()).toBe(1);
    expect((await rowOn(day(7))).status).toBe('PRESENT');
    expect((await rowOn(day(8))).status).toBe('HALF_DAY');
  });

  it('an uploaded sheet replaces the leave on its days, and keeps a half day of leave beside half a day worked', async () => {
    await giveLeave(10, 10, 0.5, true);
    const server = app.getHttpServer();
    const auth = { Authorization: `Bearer ${token}` };
    const row = (n: number, from: string, to: string) => ({ employeeId: code, date: day(n), inTime: `${day(n)} ${from}`, outTime: `${day(n)} ${to}` });
    const code = (await prisma.user.findFirstOrThrow({ where: { id: employeeId, organizationId } })).employeeId;
    const batch = await request(server).post('/attendance/import').set(auth).send({ rows: [row(9, '04:00:00', '13:00:00'), row(10, '04:00:00', '08:30:00')] }).expect(201);
    const id = (batch.body as { id: string }).id;
    await request(server).post(`/attendance/import/${id}/validate`).set(auth).expect(201);
    const done = await request(server).post(`/attendance/import/${id}/execute`).set(auth).expect(201);
    expect((done.body as { executionResult: object }).executionResult).toMatchObject({ imported: 2, skipped: 0, errors: 0 });
    expect((await live()).map((l) => [l.startDate, l.isHalfDay])).toEqual([[day(10), true]]);
    expect((await rowOn(day(9))).status).toBe('PRESENT');
  });

  it('the status column marks Present, Half day and Absent as HR would by hand', async () => {
    const server = app.getHttpServer();
    const auth = { Authorization: `Bearer ${token}` };
    const code = (await prisma.user.findFirstOrThrow({ where: { id: employeeId, organizationId } })).employeeId;
    const timed = (n: number, status: string, to: string) => ({ employeeId: code, date: day(n), status, inTime: `${day(n)} 04:00:00`, outTime: `${day(n)} ${to}` });
    const rows = [
      timed(14, 'Present', '05:00:00'),
      timed(15, 'Half day', '13:00:00'),
      { employeeId: code, date: day(16), status: 'Absent' },
      { employeeId: code, date: day(13), status: 'absent' },
    ];
    const batch = await request(server).post('/attendance/import').set(auth).send({ rows }).expect(201);
    const id = (batch.body as { id: string }).id;
    const checked = await request(server).post(`/attendance/import/${id}/validate`).set(auth).expect(201);
    expect((checked.body as { status: string }).status).toBe('VALIDATED');
    const done = await request(server).post(`/attendance/import/${id}/execute`).set(auth).expect(201);
    // The last row is a Sunday, which is never marked Absent.
    expect((done.body as { executionResult: object }).executionResult).toMatchObject({ imported: 3, skipped: 1, errors: 0 });
    expect((await rowOn(day(14))).status).toBe('PRESENT');
    expect((await rowOn(day(15))).status).toBe('HALF_DAY');
    expect((await rowOn(day(16))).status).toBe('ABSENT');
  });

  it('one batch takes leave rows too, and a leave replaces a worked day', async () => {
    const server = app.getHttpServer();
    const auth = { Authorization: `Bearer ${token}` };
    const code = (await prisma.user.findFirstOrThrow({ where: { id: employeeId, organizationId } })).employeeId;
    await prisma.leaveBalance.update({ where: { id: balanceId, organizationId }, data: { availed: 0 } });
    // day(14) was marked Present above; day(17) is new.
    const rows = [
      { employeeId: code, date: day(14), endDate: day(14), leaveType: 'CL' },
      { employeeId: code, date: day(17), inTime: `${day(17)} 04:00:00`, outTime: `${day(17)} 13:00:00` },
    ];
    const batch = await request(server).post('/attendance/import').set(auth).send({ rows }).expect(201);
    const id = (batch.body as { id: string }).id;
    const checked = await request(server).post(`/attendance/import/${id}/validate`).set(auth).expect(201);
    expect(checked.body).toMatchObject({ status: 'VALIDATED' });
    const done = await request(server).post(`/attendance/import/${id}/execute`).set(auth).expect(201);
    expect((done.body as { executionResult: object }).executionResult).toMatchObject({ imported: 2, errors: 0 });
    expect((await rowOn(day(14))).status).toBe('ON_LEAVE');
    expect((await rowOn(day(17))).status).toBe('PRESENT');
    expect(await availed()).toBe(1);
  });
});
