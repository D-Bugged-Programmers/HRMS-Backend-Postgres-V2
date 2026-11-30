import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { PDFParse } from 'pdf-parse';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { createValidationPipe } from '../src/common/validation-pipe';

const PASSWORD = 'TestPass123!';
interface Structure { status: string; issues: string[]; excludedComponentCodes: string[]; annexureAvailable: boolean; startsOn: string | null; structure: { componentCode: string; synthesized?: boolean }[] }

describe('Salary structure status and annexure (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  const people: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const ymd = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };

  const structureOf = async (who: string, viewer = who) =>
    (await api().get(`/employee-salary/${people[who].id}/structure`).set(as(viewer)).expect(200)).body as Structure;
  const pdf = (who: string, viewer = who) =>
    api().get(`/employee-salary/${people[who].id}/structure/pdf`).set(as(viewer)).buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
  const refusal = async (who: string, viewer = who) => {
    const res = await pdf(who, viewer);
    expect(res.status).toBe(400);
    expect(String(res.headers['content-type'])).not.toContain('pdf');
    return (JSON.parse((res.body as Buffer).toString()) as { message: string }).message;
  };
  const pdfText = async (who: string) => {
    const res = await pdf(who).expect(200);
    expect(String(res.headers['content-type'])).toContain('application/pdf');
    return (await new PDFParse({ data: new Uint8Array(res.body as Buffer) }).getText()).text;
  };
  const save = (who: string, lines: Record<string, unknown>[], effectiveFrom: string) =>
    api().post(`/employee-salary/${people[who].id}/structure/bulk`).set(as('admin')).send({ effectiveFrom, lines }).expect(201);
  const fixed = (componentCode: string, fixedAmount: number) => ({ componentCode, valueType: 'FIXED', fixedAmount });
  const hra = (percentageValue: number) => ({ componentCode: 'HRA', valueType: 'PERCENTAGE', percentageValue, percentageOf: 'BASIC' });
  const downloads = (who: string) => prisma.privacyAuditLog.count({ where: { action: 'SALARY_STRUCTURE_DOWNLOADED', targetUserId: people[who].id } });

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Salary Org', name: 'Founder', email: 'ss-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'ss-admin@example.test' } });
    people.admin = { id: founder.id, token: (await api().post('/auth/login').send({ email: 'ss-admin@example.test', password: PASSWORD })).body.accessToken };
    for (const [key, name] of [['none', 'No Pay'], ['partial', 'Part Pay'], ['full', 'Full Pay'], ['later', 'Later Pay']]) {
      const res = await api().post('/employees').set(as('admin')).send({ name, email: `ss-${key}@example.test`, joiningDate: '2025-01-01' });
      expect(res.status).toBe(201);
      people[key] = { id: res.body.employee.id, token: (await api().post('/auth/login').send({ email: `ss-${key}@example.test`, password: res.body.generatedPassword })).body.accessToken };
    }
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('nothing saved: not set up (though a default HRA line is still listed), and no annexure for anyone', async () => {
    const s = await structureOf('none');
    expect(s).toMatchObject({ status: 'NOT_SET_UP', annexureAvailable: false, startsOn: null, issues: [] });
    expect(s.structure.some((r) => r.componentCode === 'HRA' && r.synthesized)).toBe(true);
    expect(await refusal('none')).toBe('Salary structure not set up.');
    expect(await refusal('none', 'admin')).toBe('Salary structure not set up.');
    expect(await downloads('none')).toBe(0);
    expect(await prisma.employeeSalaryComponent.count({ where: { employeeId: people.none.id } })).toBe(0);
  });

  it('a structure that starts later is not set up today, and says when it starts', async () => {
    await save('later', [fixed('BASIC', 20000)], ymd(30));
    expect(await structureOf('later')).toMatchObject({ status: 'NOT_SET_UP', annexureAvailable: false, startsOn: ymd(30) });
    expect(await refusal('later')).toBe('Salary structure not set up.');
  });

  it('HRA saved without Basic: incomplete, and no annexure even though other pay is above zero', async () => {
    await save('partial', [fixed('CONVEYANCE', 1600), hra(40)], ymd(-10));
    const s = await structureOf('partial');
    expect(s).toMatchObject({ status: 'INCOMPLETE', annexureAvailable: false, excludedComponentCodes: ['HRA'] });
    expect(s.issues[0]).toMatch(/is a percentage of .*Basic.*, which is not part of this salary structure/);
    expect(await refusal('partial')).toContain('The salary structure is incomplete, so the salary annexure is not available.');
    expect(await downloads('partial')).toBe(0);
    // No Basic was made up for it.
    expect(await prisma.employeeSalaryComponent.count({ where: { employeeId: people.partial.id, componentCode: 'BASIC' } })).toBe(0);
  });

  it('adding Basic completes it, and the screen and annexure follow at once', async () => {
    await save('partial', [fixed('BASIC', 20000)], ymd(-10));
    expect(await structureOf('partial')).toMatchObject({ status: 'READY', annexureAvailable: true, issues: [], excludedComponentCodes: [] });
    const text = await pdfText('partial');
    expect(text).toContain('20,000');
    expect(text).toContain('8,000');
  });

  it('a complete structure: ready, downloadable by the person and by HR/Admin, with its real figures', async () => {
    await save('full', [fixed('BASIC', 30000), fixed('CONVEYANCE', 0)], ymd(-20));
    expect(await structureOf('full')).toMatchObject({ status: 'READY', annexureAvailable: true });
    const text = await pdfText('full');
    expect(text).toContain('30,000');
    expect(text).toContain('12,000'); // default HRA, 40% of Basic
    await pdf('full', 'admin').expect(200);
    // The audit trail is written after the response has gone, so wait for it.
    for (let tries = 0; tries < 50 && (await downloads('full')) < 2; tries += 1) await new Promise((r) => setTimeout(r, 100));
    expect(await downloads('full')).toBe(2);
  });

  it('a later revision is what both show', async () => {
    await save('full', [fixed('BASIC', 33000)], ymd(0));
    expect((await structureOf('full')).status).toBe('READY');
    expect(await pdfText('full')).toContain('33,000');
  });

  it('keeps the existing access rule: another employee sees neither', async () => {
    await api().get(`/employee-salary/${people.full.id}/structure`).set(as('none')).expect(403);
    await pdf('full', 'none').expect(403);
  });
});
