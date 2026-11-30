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
interface Row { key: string; stage: string; inCurrentStage: boolean; unlocked: boolean }
interface WithStage { currentStage: string; letters: Row[] }

describe('My Letters current stage (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  const people: Record<string, { id: string; token: string; email: string; password: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const mine = async (who = 'emp') => (await api().get(`/employees/${people[who].id}/letters`).query({ withStage: 'true' }).set(as(who)).expect(200)).body as WithStage;
  const kept = (rows: Row[]) => rows.map((r) => `${r.key}:${r.stage}:${r.unlocked}`).sort();
  const issuedRows = () => prisma.issuedLetter.findMany({ where: { employeeId: people.emp.id }, orderBy: { key: 'asc' } });
  const setStatus = (employmentStatus: string) => api().patch(`/employees/${people.emp.id}`).set(as('admin')).send({ employmentStatus });

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Stage Org', name: 'Founder', email: 'st-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'st-admin@example.test' } });
    people.admin = { id: founder.id, email: founder.email, password: PASSWORD, token: (await api().post('/auth/login').send({ email: founder.email, password: PASSWORD })).body.accessToken };
    for (const [key, name] of [['emp', 'Stage Person'], ['other', 'Other Person']]) {
      const email = `st-${key}@example.test`;
      const res = await api().post('/employees').set(as('admin')).send({ name, email, joiningDate: '2025-01-01', designation: 'Engineer' });
      expect(res.status).toBe(201);
      people[key] = { id: res.body.employee.id, email, password: res.body.generatedPassword, token: (await api().post('/auth/login').send({ email, password: res.body.generatedPassword })).body.accessToken };
    }
    // One hiring letter the employee can open: made visible by HR and issued.
    await api().patch(`/employees/${people.emp.id}/letters/offerLetter/access`).set(as('admin')).send({ enabled: true }).expect(200);
    await api().get(`/employees/${people.emp.id}/letters/offerLetter`).set(as('admin')).expect(200);
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  let before: { letters: string[]; issued: unknown };

  it('a new employee who joined long ago is still Onboarding (so Hiring) until HR changes the status', async () => {
    expect(await prisma.user.findUniqueOrThrow({ where: { id: people.emp.id } })).toMatchObject({ employmentStatus: 'ONBOARDING', isActive: true });
    const res = await mine();
    expect(res.currentStage).toBe('HIRING');
    expect(res.letters.map((l) => l.key)).toEqual(['offerLetter']);
    expect(res.letters[0]).toMatchObject({ stage: 'HIRING', inCurrentStage: true, unlocked: true });
    before = { letters: kept(res.letters), issued: await issuedRows() };
  });

  it('without the new option the answer is the same plain list as before', async () => {
    const plain = (await api().get(`/employees/${people.emp.id}/letters`).set(as('emp')).expect(200)).body as Row[];
    expect(Array.isArray(plain)).toBe(true);
    expect(plain).toEqual((await mine()).letters);
  });

  it.each([
    ['PROBATION', 'PROBATION'],
    ['CONFIRMED', 'EMPLOYMENT'],
    ['ON_HOLD', 'EMPLOYMENT'],
  ])('HR sets %s: the stage becomes %s, even with no letter from it, and the hiring letter stays where it was', async (status, stage) => {
    expect((await setStatus(status)).status).toBe(200);
    for (let again = 0; again < 2; again += 1) {
      const res = await mine();
      expect(res.currentStage).toBe(stage);
      const offer = res.letters.find((l) => l.key === 'offerLetter')!;
      expect(offer).toMatchObject({ stage: 'HIRING', inCurrentStage: false, unlocked: true });
      expect(res.letters.filter((l) => l.inCurrentStage).every((l) => l.stage === stage)).toBe(true);
    }
    expect((await issuedRows()).filter((r) => r.key === 'offerLetter')).toEqual(before.issued);
    await api().get(`/employees/${people.emp.id}/letters/offerLetter`).set(as('emp')).expect(200);
  });

  it('stays Employment after signing in again', async () => {
    await setStatus('CONFIRMED');
    people.emp.token = (await api().post('/auth/login').send({ email: people.emp.email, password: people.emp.password })).body.accessToken;
    expect((await mine()).currentStage).toBe('EMPLOYMENT');
  });

  it('keeps the existing rules for people leaving or gone, and cannot be moved back to Onboarding', async () => {
    expect((await setStatus('ONBOARDING')).status).toBe(400);
    await prisma.user.update({ where: { id: people.emp.id }, data: { employmentStatus: 'NOTICE_PERIOD' } });
    expect((await mine()).currentStage).toBe('EXIT');
  });

  it('keeps access as it was: another employee gets neither letters nor stage', async () => {
    const res = await api().get(`/employees/${people.emp.id}/letters`).query({ withStage: 'true' }).set(as('other')).expect(403);
    expect(JSON.stringify(res.body)).not.toContain('currentStage');
    await api().get(`/employees/${people.emp.id}/letters`).query({ withStage: 'true' }).expect(401);
  });
});
