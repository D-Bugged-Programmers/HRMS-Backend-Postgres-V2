import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { createValidationPipe } from '../src/common/validation-pipe';

const PASSWORD = 'TestPass123!';
interface Fetched { savedRegime: string | null; declaration: { status: string; regimeChosen: string; section80C: number } | null }

describe('Tax declaration: saved regime and submission (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let current = '';
  let previous = '';
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const send = (who: string, body: Record<string, unknown>) => api().post('/tax-declarations').set(as(who)).send({ financialYear: current, ...body });
  const fetchFor = async (who: string, financialYear = current) =>
    (await api().get('/tax-declarations').query({ financialYear }).set(as(who)).expect(200)).body as Fetched;
  const rows = (who: string) => prisma.employeeTaxDeclaration.findMany({ where: { employeeId: people[who].id } });
  const submissions = (who: string) =>
    prisma.auditLog.findMany({ where: { module: 'PAYROLL', action: { startsWith: 'TAX_DECLARATION_' } } }).then((all) =>
      all.filter((a) => { const d = a.details as { employeeId?: string; status?: string } | null; return d?.employeeId === people[who].id && d?.status === 'SUBMITTED'; }).length);

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Tax Org', name: 'Founder', email: 'tx-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'tx-admin@example.test' } });
    people.admin = { id: founder.id, token: (await api().post('/auth/login').send({ email: 'tx-admin@example.test', password: PASSWORD })).body.accessToken };
    for (const [key, name] of [['one', 'Tax One'], ['two', 'Tax Two'], ['three', 'Tax Three']]) {
      const res = await api().post('/employees').set(as('admin')).send({ name, email: `tx-${key}@example.test`, joiningDate: '2024-01-01' });
      expect(res.status).toBe(201);
      people[key] = { id: res.body.employee.id, token: (await api().post('/auth/login').send({ email: `tx-${key}@example.test`, password: res.body.generatedPassword })).body.accessToken };
    }
    const years = (await api().get('/tax-declarations/financial-years').set(as('one')).expect(200)).body as { current: string; years: string[] };
    current = years.current;
    previous = years.years[0];
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('nothing saved: no saved regime, and a direct submission is refused and creates nothing', async () => {
    expect(await fetchFor('one')).toMatchObject({ savedRegime: null, declaration: null });
    for (const body of [{ submit: true }, { submit: true, regimeChosen: 'OLD' }, { submit: true, regimeChosen: 'NEW', section80C: 0 }]) {
      const res = await send('one', body).expect(400);
      expect(String(res.body.message)).toContain('Save your tax regime before submitting');
    }
    expect(await rows('one')).toHaveLength(0);
  });

  it('a row without a chosen regime (figures only) is not a saved regime', async () => {
    await send('two', { section80C: 5000 }).expect(201);
    expect(await fetchFor('two')).toMatchObject({ savedRegime: null, declaration: { status: 'DRAFT', regimeChosen: 'NEW' } });
    await send('two', { submit: true }).expect(400);
  });

  it('a rejected save leaves the saved state as it was', async () => {
    await send('one', { regimeChosen: 'OLD', section80C: 999999999 }).expect(400);
    expect(await fetchFor('one')).toMatchObject({ savedRegime: null, declaration: null });
  });

  it('after saving (with no salary structure, which is allowed) the saved regime is reported and kept per year', async () => {
    const comparison = (await api().get('/payroll/regime-comparison').query({ financialYear: current }).set(as('one')).expect(200)).body as { available: boolean; reason?: string };
    expect(comparison).toEqual({ available: false, reason: 'No salary structure is set up yet.' });
    await send('one', { regimeChosen: 'OLD' }).expect(201);
    expect(await fetchFor('one')).toMatchObject({ savedRegime: 'OLD', declaration: { status: 'DRAFT' } });
    expect(await fetchFor('one', previous)).toMatchObject({ savedRegime: null, declaration: null });
  });

  it('submitting with another, unsaved regime is refused and changes nothing', async () => {
    const res = await send('one', { submit: true, regimeChosen: 'NEW' }).expect(400);
    expect(String(res.body.message)).toContain('not saved yet');
    expect(await fetchFor('one')).toMatchObject({ savedRegime: 'OLD', declaration: { status: 'DRAFT' } });
  });

  it('six submissions at once: one goes through and is recorded once', async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => send('one', { submit: true, regimeChosen: 'OLD' })));
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    expect(all.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(await fetchFor('one')).toMatchObject({ savedRegime: 'OLD', declaration: { status: 'SUBMITTED' } });
    expect(await submissions('one')).toBe(1);
    await send('one', { submit: true }).expect((r) => expect([400, 409]).toContain(r.status));
    expect(await submissions('one')).toBe(1);
  });

  it('first saves sent at once leave one row and no server error', async () => {
    const all = await Promise.all(Array.from({ length: 5 }, () => send('three', { regimeChosen: 'NEW' })));
    expect(all.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(all.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
    expect(await rows('three')).toHaveLength(1);
  });

  it('HR setting a regime counts as chosen', async () => {
    await api().post('/tax-declarations/regime').set(as('admin')).send({ employeeIds: [people.two.id], financialYear: current, regime: 'NEW', reason: 'Start of the year' }).expect(201);
    expect(await fetchFor('two')).toMatchObject({ savedRegime: 'NEW', declaration: { section80C: 5000 } });
  });

  it('the migration marks existing rows as chosen without touching anything else', async () => {
    await prisma.employeeTaxDeclaration.updateMany({ data: { regimeConfirmed: false } });
    const strip = (all: Awaited<ReturnType<typeof rows>>) => all.map(({ regimeConfirmed, ...rest }) => { void regimeConfirmed; return rest; });
    const before = await prisma.employeeTaxDeclaration.findMany({ orderBy: { id: 'asc' } });
    const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20270212090000_tax_regime_confirmed/migration.sql'), 'utf8');
    await prisma.$executeRawUnsafe(sql.slice(sql.indexOf('UPDATE ')).replace(/;\s*$/, ''));
    const after = await prisma.employeeTaxDeclaration.findMany({ orderBy: { id: 'asc' } });
    expect(after.every((r) => r.regimeConfirmed)).toBe(true);
    expect(strip(after)).toEqual(strip(before));
  });
});
