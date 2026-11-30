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
describe('Comp-off: one active claim per person and day (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string;
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (w: string) => ({ Authorization: `Bearer ${people[w].token}` });
  const today = new Date(); today.setUTCDate(today.getUTCDate() - 3);
  const day = (n: number) => { const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - n)); return d.toISOString().slice(0, 10); };
  const claim = (who: string, date: string) => api().post('/comp-offs').set(as(who)).send({ earnedForDate: date, reason: 'worked' });
  const active = (who: string, date: string) => prisma.compOff.count({ where: { organizationId: org, employeeId: people[who].id, earnedForDate: date, status: { not: 'REJECTED' } } });

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Dup Org', name: 'Founder', email: 'dp-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'dp-admin@example.test' } }); org = f.organizationId;
    people.admin = { id: f.id, token: (await api().post('/auth/login').send({ email: 'dp-admin@example.test', password: PASSWORD })).body.accessToken };
    for (const k of ['one', 'two']) {
      const r = await api().post('/employees').set(as('admin')).send({ name: `Dp ${k === 'one' ? 'Uno' : 'Dos'}`, email: `dp-${k}@example.test`, joiningDate: '2025-01-01' });
      expect(r.status).toBe(201);
      people[k] = { id: r.body.employee.id, token: (await api().post('/auth/login').send({ email: `dp-${k}@example.test`, password: r.body.generatedPassword })).body.accessToken };
    }
    // Comp-off is for work on a weekly off or a holiday: these days are company holidays.
    await prisma.holiday.createMany({ data: Array.from({ length: 12 }, (_, i) => ({ organizationId: org, name: `Day ${i}`, date: day(i), year: Number(day(i).slice(0, 4)), departmentId: null, type: 'COMPANY', isOptional: false, isActive: true })) as never });
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  it('a single claim is created once', async () => {
    expect((await claim('one', day(0))).status).toBe(201);
    expect(await active('one', day(0))).toBe(1);
  });

  it('ten requests for the same day at the same moment: exactly one is created, the rest are told it already exists', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => claim('one', day(1))));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.message).toMatch(/already exists/);
    expect(await active('one', day(1))).toBe(1);
  });

  it('two bulk requests (a double tap on Submit) for the same days create each day once', async () => {
    const send = () => api().post('/comp-offs/bulk').set(as('one')).send({ dates: [day(2), day(3)], reason: 'worked' });
    const [a, b] = await Promise.all([send(), send()]);
    const created = [a, b].flatMap((r) => (r.status === 201 ? r.body.created : []));
    expect(created.length).toBe(2);
    expect(await active('one', day(2))).toBe(1);
    expect(await active('one', day(3))).toBe(1);
    // The loser never got an error page: it is either told every date failed (400) or which ones did.
    for (const r of [a, b]) expect([201, 400]).toContain(r.status);
  });

  it('different days, and the same day for different people, are all allowed', async () => {
    expect((await claim('one', day(4))).status).toBe(201);
    expect((await claim('one', day(5))).status).toBe(201);
    const [x, y] = await Promise.all([claim('one', day(6)), claim('two', day(6))]);
    expect([x.status, y.status]).toEqual([201, 201]);
  });

  it('a rejected claim does not block the same day again (the existing rule); the new one then does', async () => {
    const first = await claim('two', day(7)); expect(first.status).toBe(201);
    await prisma.compOff.update({ where: { id: first.body.id }, data: { status: 'REJECTED' } });
    const again = await claim('two', day(7)); expect(again.status).toBe(201);
    expect(await prisma.compOff.count({ where: { organizationId: org, employeeId: people.two.id, earnedForDate: day(7) } })).toBe(2);
    expect((await claim('two', day(7))).status).toBe(409);
  });

  it('every non-rejected status counts as a claim (approved, used, expired)', async () => {
    for (const [i, status] of (['APPROVED', 'AVAILED', 'PARTIALLY_AVAILED', 'EXPIRED'] as const).entries()) {
      const d = day(8 + (i % 4));
      const row = await prisma.compOff.findFirst({ where: { organizationId: org, employeeId: people.two.id, earnedForDate: d } });
      if (row) continue;
      await prisma.compOff.create({ data: { organizationId: org, employeeId: people.two.id, earnedForDate: d, status, daysEarned: 1 } });
      expect((await claim('two', d)).status).toBe(409);
    }
  });

  it('the database refuses a duplicate even when the request bypasses the app entirely', async () => {
    const d = day(11);
    const insert = () => prisma.compOff.create({ data: { organizationId: org, employeeId: people.one.id, earnedForDate: d, status: 'PENDING', daysEarned: 1 } });
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: 'P2002' });
    // ...and allows it again once the first is rejected.
    await prisma.compOff.updateMany({ where: { organizationId: org, employeeId: people.one.id, earnedForDate: d }, data: { status: 'REJECTED' } });
    await expect(insert()).resolves.toBeTruthy();
  });

  it('applying the migration to data that already has duplicates stops with a clear message and changes nothing', async () => {
    // Remove the index, create a duplicate the way old data could have one, and run the migration's own SQL.
    await prisma.$executeRawUnsafe('DROP INDEX "comp_offs_one_active_claim_per_day"');
    const d = day(9);
    await prisma.compOff.createMany({ data: [1, 2].map(() => ({ organizationId: org, employeeId: people.one.id, earnedForDate: d, status: 'APPROVED' as const, daysEarned: 1 })) });
    const before = await prisma.compOff.count();
    const sql = require('fs').readFileSync(path.join(__dirname, '../prisma/migrations/20270209090000_comp_off_one_active_claim/migration.sql'), 'utf8') as string;
    await expect(prisma.$executeRawUnsafe(sql.slice(sql.indexOf('DO $$')).split('CREATE UNIQUE INDEX')[0])).rejects.toThrow(/Cannot add the comp-off uniqueness rule: 1 employee\/date/);
    expect(await prisma.compOff.count()).toBe(before);
    // Once the duplicate is resolved (here: one of the two rejected), the whole migration applies.
    await prisma.compOff.updateMany({ where: { organizationId: org, employeeId: people.one.id, earnedForDate: d }, data: { status: 'REJECTED' } });
    await prisma.compOff.update({ where: { id: (await prisma.compOff.findFirstOrThrow({ where: { organizationId: org, employeeId: people.one.id, earnedForDate: d } })).id }, data: { status: 'APPROVED' } });
    const guard = sql.slice(sql.indexOf('DO $$'));
    await prisma.$executeRawUnsafe(guard.split('CREATE UNIQUE INDEX')[0]);
    await prisma.$executeRawUnsafe('CREATE UNIQUE INDEX' + guard.split('CREATE UNIQUE INDEX')[1]);
    await expect(prisma.compOff.create({ data: { organizationId: org, employeeId: people.one.id, earnedForDate: d, status: 'PENDING', daysEarned: 1 } })).rejects.toMatchObject({ code: 'P2002' });
  });
});
