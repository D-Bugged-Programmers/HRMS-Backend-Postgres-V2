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
describe('Roster (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string;
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (w: string) => ({ Authorization: `Bearer ${people[w].token}` });
  const shift = (who: string, date: string, extra: Record<string, unknown> = {}) => ({ employeeId: people[who].id, date, kind: 'SHIFT', label: 'Morning', startTime: '09:00', endTime: '18:00', breakMinutes: 30, ...extra });
  const mine = async (who: string, from: string, to: string) => (await api().get('/roster/mine').query({ from, to }).set(as(who)).expect(200)).body;
  const notes = (who: string, like: string) => prisma.notification.count({ where: { organizationId: org, userId: people[who].id, title: { contains: like } } });

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Roster Org', name: 'Founder', email: 'ro-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'ro-admin@example.test' } }); org = f.organizationId;
    people.admin = { id: f.id, token: (await api().post('/auth/login').send({ email: 'ro-admin@example.test', password: PASSWORD })).body.accessToken };
    const add = async (k: string, name: string, extra: Record<string, unknown> = {}) => {
      const r = await api().post('/employees').set(as('admin')).send({ name, email: `ro-${k}@example.test`, joiningDate: '2025-01-01', ...extra });
      expect(r.status).toBe(201);
      people[k] = { id: r.body.employee.id, token: (await api().post('/auth/login').send({ email: `ro-${k}@example.test`, password: r.body.generatedPassword })).body.accessToken };
    };
    await add('mgr', 'Ro Manager', { role: 'MANAGER' });
    await add('emp', 'Ro Employee', { reportingManagerId: people.mgr.id });
    await add('emp2', 'Ro Second', { reportingManagerId: people.mgr.id });
    await add('outsider', 'Ro Outsider');
    await add('mgr2', 'Ro Other Manager', { role: 'MANAGER' });
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  it('before anything is planned the employee is told there is nothing (not an error)', async () => {
    expect(await mine('emp', '2027-01-04', '2027-01-10')).toEqual({ from: '2027-01-04', to: '2027-01-10', state: 'NONE', entries: [] });
  });

  it('a manager drafts a week for their reportee: the employee sees none of it, only that a roster is being prepared', async () => {
    const r = await api().put('/roster').set(as('mgr')).send({ entries: [shift('emp', '2027-01-04'), shift('emp', '2027-01-05', { label: 'Late', startTime: '13:00', endTime: '22:00' }), { employeeId: people.emp.id, date: '2027-01-06', kind: 'DAY_OFF' }] });
    expect({ s: r.status, b: r.body }).toEqual({ s: 200, b: { created: 3, updated: 0 } });
    const seen = await mine('emp', '2027-01-04', '2027-01-10');
    expect(seen.state).toBe('NOT_PUBLISHED');
    expect(seen.entries).toEqual([]);
    const team = (await api().get('/roster').query({ from: '2027-01-04', to: '2027-01-10' }).set(as('mgr')).expect(200)).body.entries;
    expect(team).toHaveLength(3);
    expect(team.every((e: { published: boolean }) => !e.published)).toBe(true);
  });

  it('publishing shows it to the employee, in date order with times, shift names and the day off, and tells them once', async () => {
    const r = await api().post('/roster/publish').set(as('mgr')).send({ from: '2027-01-04', to: '2027-01-10' });
    expect(r.body).toEqual({ published: 3, employees: 1 });
    const seen = await mine('emp', '2027-01-04', '2027-01-10');
    expect(seen.state).toBe('PUBLISHED');
    expect(seen.entries.map((e: { date: string; kind: string; label: string | null; startTime: string | null; endTime: string | null }) => [e.date, e.kind, e.label, e.startTime, e.endTime])).toEqual([
      ['2027-01-04', 'SHIFT', 'Morning', '09:00', '18:00'], ['2027-01-05', 'SHIFT', 'Late', '13:00', '22:00'], ['2027-01-06', 'DAY_OFF', null, null, null],
    ]);
    expect(await notes('emp', 'roster is published')).toBe(1);
    expect(await api().post('/roster/publish').set(as('mgr')).send({ from: '2027-01-04', to: '2027-01-10' }).then((x) => x.body)).toEqual({ published: 0, employees: 0 });
    expect(await notes('emp', 'roster is published')).toBe(1);
    expect(await prisma.auditLog.count({ where: { organizationId: org, action: 'ROSTER_PUBLISHED' } })).toBe(1);
  });

  it('periods without entries stay empty, week or month, and other people never see this one', async () => {
    expect((await mine('emp', '2027-01-11', '2027-01-17')).state).toBe('NONE');
    const month = await mine('emp', '2027-01-01', '2027-01-31');
    expect(month.entries).toHaveLength(3);
    for (const who of ['emp2', 'outsider', 'mgr']) expect(await mine(who, '2027-01-01', '2027-01-31')).toMatchObject({ state: 'NONE', entries: [] });
  });

  it('changing a published day keeps it visible and tells the employee; clearing removes it and tells them too', async () => {
    await api().put('/roster').set(as('mgr')).send({ entries: [shift('emp', '2027-01-04', { startTime: '11:00', endTime: '20:00' })] }).expect(200);
    expect((await mine('emp', '2027-01-04', '2027-01-04')).entries[0]).toMatchObject({ startTime: '11:00', endTime: '20:00', published: true });
    expect(await notes('emp', 'roster was changed')).toBe(1);
    await api().delete('/roster').query({ employeeId: people.emp.id, date: '2027-01-05' }).set(as('mgr')).expect(200);
    expect((await mine('emp', '2027-01-04', '2027-01-10')).entries).toHaveLength(2);
    expect(await notes('emp', 'roster was changed')).toBe(2);
    await api().delete('/roster').query({ employeeId: people.emp.id, date: '2027-01-05' }).set(as('mgr')).expect(404);
  });

  it('only the right people can plan: employees never, managers only their team, Admin anyone', async () => {
    const body = { entries: [shift('emp', '2027-02-01')] };
    await api().put('/roster').set(as('emp')).send(body).expect(403);
    await api().get('/roster').query({ from: '2027-02-01', to: '2027-02-07' }).set(as('emp')).expect(403);
    await api().post('/roster/publish').set(as('emp')).send({ from: '2027-02-01', to: '2027-02-07' }).expect(403);
    await api().delete('/roster').query({ employeeId: people.emp.id, date: '2027-01-04' }).set(as('emp')).expect(403);
    await api().put('/roster').set(as('mgr2')).send(body).expect(403);                     // another manager's reportee
    await api().put('/roster').set(as('mgr')).send({ entries: [shift('outsider', '2027-02-01')] }).expect(403);
    await api().put('/roster').set(as('mgr')).send({ entries: [shift('mgr', '2027-02-01')] }).expect(403); // not themselves
    await api().get('/roster').query({ from: '2027-02-01', to: '2027-02-07', employeeId: people.outsider.id }).set(as('mgr')).expect(403);
    await api().delete('/roster').query({ employeeId: people.emp.id, date: '2027-01-04' }).set(as('mgr2')).expect(403);
    await api().put('/roster').set(as('admin')).send({ entries: [shift('outsider', '2027-02-01')] }).expect(200);
    expect(await prisma.rosterEntry.count({ where: { organizationId: org, date: '2027-02-01' } })).toBe(1);
    // A manager's team view contains only their team, never the outsider's draft.
    const team = (await api().get('/roster').query({ from: '2027-02-01', to: '2027-02-07' }).set(as('mgr')).expect(200)).body.entries;
    expect(team).toEqual([]);
    await api().get('/roster/mine').query({ from: '2027-02-01', to: '2027-02-07' }).expect(401);
  });

  it('bad requests are refused with a message, and nothing is half saved', async () => {
    const put = (entries: unknown[]) => api().put('/roster').set(as('mgr')).send({ entries });
    const before = await prisma.rosterEntry.count();
    for (const bad of [
      [shift('emp', '2027-02-30')], [shift('emp', '2027-02-02', { startTime: '9am' })], [shift('emp', '2027-02-02', { endTime: undefined })],
      [shift('emp', '2027-02-02', { startTime: '09:00', endTime: '09:00' })], [shift('emp', '2027-02-02', { breakMinutes: 600 })],
      [shift('emp', '2027-02-02', { kind: 'HOLIDAY' })], [shift('emp', '2027-02-02', { employeeId: undefined })],
      [shift('emp', '2027-02-02'), shift('emp', '2027-02-02')], [shift('emp', '2027-02-03'), shift('outsider', '2027-02-03')],
    ]) expect((await put(bad)).status).toBeGreaterThanOrEqual(400);
    expect((await api().put('/roster').set(as('mgr')).send({ entries: [] })).status).toBe(400);
    expect((await api().put('/roster').set(as('mgr')).send({ entries: [{ ...shift('emp', '2027-02-02'), extra: 1 }] })).status).toBe(400);
    expect(await prisma.rosterEntry.count()).toBe(before);
    for (const q of [{ from: '2027-01-10', to: '2027-01-04' }, { from: '2027-01-01', to: '2027-06-01' }, { from: 'x', to: '2027-01-04' }]) {
      await api().get('/roster/mine').query(q).set(as('emp')).expect(400);
    }
  });

  it('an overnight shift and a shift crossing a month end are stored as given', async () => {
    await api().put('/roster').set(as('mgr')).send({ entries: [shift('emp2', '2027-01-31', { label: 'Night', startTime: '22:00', endTime: '06:00', breakMinutes: 30 }), shift('emp2', '2027-02-01')] }).expect(200);
    await api().post('/roster/publish').set(as('mgr')).send({ from: '2027-01-31', to: '2027-02-01', employeeIds: [people.emp2.id] }).expect(201);
    const seen = await mine('emp2', '2027-01-25', '2027-02-07');
    expect(seen.entries.map((e: { date: string; startTime: string; endTime: string }) => [e.date, e.startTime, e.endTime])).toEqual([['2027-01-31', '22:00', '06:00'], ['2027-02-01', '09:00', '18:00']]);
  });

  it('simultaneous saves of one day leave one entry; simultaneous publishes publish each entry once', async () => {
    const saves = await Promise.all(Array.from({ length: 6 }, (_, i) => api().put('/roster').set(as('mgr')).send({ entries: [shift('emp2', '2027-03-01', { startTime: `0${i}:00`, endTime: '18:00' })] })));
    expect(saves.every((r) => r.status === 200)).toBe(true);
    expect(await prisma.rosterEntry.count({ where: { organizationId: org, employeeId: people.emp2.id, date: '2027-03-01' } })).toBe(1);
    const pubs = await Promise.all(Array.from({ length: 5 }, () => api().post('/roster/publish').set(as('mgr')).send({ from: '2027-03-01', to: '2027-03-01' })));
    expect(pubs.map((r) => r.body.published).reduce((a: number, b: number) => a + b, 0)).toBe(1);
    expect(await notes('emp2', 'roster is published')).toBe(2); // the earlier one (31 Jan) and this one
  });

  it('the usual shift is not a roster: an employee with a department shift but no entries has no roster', async () => {
    const dept = await prisma.department.create({ data: { organizationId: org, name: 'Usual', code: 'USL', shiftStartTime: '09:00', shiftEndTime: '18:00' } as never });
    await prisma.user.update({ where: { id: people.outsider.id }, data: { departmentId: dept.id } });
    expect(await mine('outsider', '2027-04-01', '2027-04-30')).toMatchObject({ state: 'NONE', entries: [] });
  });
});
