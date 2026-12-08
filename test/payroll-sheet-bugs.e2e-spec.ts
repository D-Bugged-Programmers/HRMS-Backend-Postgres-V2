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

const PASSWORD = 'TestPass123!';

// The "Payroll Bugs New" sheet, checked through the real API.
describe('Payroll sheet bugs (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;
  let organizationId: string;

  const http = () => request(app.getHttpServer());
  const post = (url: string, body: object) => http().post(url).set('Authorization', `Bearer ${token}`).send(body);
  const put = (url: string, body: object) => http().put(url).set('Authorization', `Bearer ${token}`).send(body);
  const get = async (url: string) => (await http().get(url).set('Authorization', `Bearer ${token}`).expect(200)).body;
  const versions = (module: 'PF' | 'ESI' | 'PT') =>
    prisma.statutoryConfigVersion.findMany({ where: { organizationId, module }, orderBy: { effectiveFrom: 'asc' } });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    await http().post('/auth/register').send({ organizationName: 'Sheet Org', name: 'Founder', email: 'sheet-admin@example.test', password: PASSWORD });
    token = (await http().post('/auth/login').send({ email: 'sheet-admin@example.test', password: PASSWORD })).body.accessToken;
    organizationId = (await prisma.user.findFirstOrThrow({ where: { email: 'sheet-admin@example.test' } })).organizationId;
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('BUG-08 / 09 / 18: a new organization gets the new defaults', async () => {
    const { settings } = await get('/payroll-settings');
    expect(settings).toMatchObject({ pfWageCeiling: 25000, npsEmployerRate: 14, higherTdsWithoutPan: true, refundExcessTdsOnExit: false });
  });

  it('BUG-05 / 06: a later start keeps the version in force, and counts as set up', async () => {
    // A new company already holds the dated past revisions, all switched off.
    const before = await versions('PF');
    expect(before.map((v) => v.isEnabled)).toEqual([false, false, false]);
    await post('/statutory-config/setup', { employeeCount: 25, state: 'Maharashtra', pf: true, esi: true, pt: true, effectiveFrom: '2099-01-01' }).expect(201);
    const after = await versions('PF');
    expect(after).toHaveLength(4);
    expect(after[2]).toMatchObject({ id: before[2].id, effectiveFrom: before[2].effectiveFrom, isEnabled: false });
    expect(after[3]).toMatchObject({ effectiveFrom: '2099-01-01', isEnabled: true });
    expect((await get('/statutory-config/setup/status')).needsSetup).toBe(false);
  });

  it('BUG-17: a switch flipped in Payroll Settings changes today\'s version, not the scheduled one', async () => {
    await put('/payroll-settings', { pfEnabled: true }).expect(200);
    // Turning PF on also covers the untouched past periods, so an earlier month's payroll deducts it.
    expect((await versions('PF')).map((v) => v.isEnabled)).toEqual([true, true, true, true]);
    await put('/payroll-settings', { pfEnabled: false }).expect(200);
    expect((await versions('PF')).map((v) => v.isEnabled)).toEqual([true, true, false, true]);
  });

  it('BUG-04: the builder uses the rules in force on the joining date', async () => {
    const preview = async (effectiveDate?: string) =>
      (await post('/payroll/structure-preview', { mode: 'CTC', annualCtc: 1200000, ...(effectiveDate ? { effectiveDate } : {}) }).expect(201)).body;
    const today = await preview();
    expect(today.employerMonthly).toBe(0);
    expect(today.warnings.join(' ')).toContain('PF settings change on 01-01-2099');
    const joining = await preview('2099-02-01');
    expect(joining.employerMonthly).toBeGreaterThan(0);
    expect(joining.warnings.join(' ')).not.toContain('PF settings change');
  });

  it('BUG-01 / 02 / 03: the builder saves whole rupees and states what payroll pays', async () => {
    const p = (await post('/payroll/structure-preview', { mode: 'CTC', annualCtc: 1100000 }).expect(201)).body;
    for (const line of p.lines) expect(Number.isInteger(line.fixedAmount ?? 0)).toBe(true);
    for (const line of p.earnings) expect(line.annual).toBe(line.monthly * 12);
    expect(p.ctcAnnual).toBe((p.grossMonthly + p.employerMonthly) * 12);
    expect(p.notes.join(' ')).toContain('than entered');
  });

  it('BUG-07: old comp-off + pay options no longer block saving', async () => {
    await prisma.payrollSettings.updateMany({
      where: { organizationId },
      data: { workCompensation: { defaultKey: null, options: [{ key: 'BOTH', label: 'Comp-off + 1 day pay', compOffDays: 1, payDays: 1 }, { key: 'PAY_1', label: '1 day pay', compOffDays: 0, payDays: 1 }] } },
    });
    // Written behind the service's back: save once so its cache is dropped, as a real organization's read would be fresh.
    await put('/payroll-settings', { roundingDecimals: 1 }).expect(200);
    const { settings } = await get('/payroll-settings');
    expect(settings.workCompensation.options.map((o: { key: string }) => o.key)).toEqual(['PAY_1']);
    await put('/payroll-settings', { workCompensation: settings.workCompensation, roundingDecimals: 0 }).expect(200);
  });
});
