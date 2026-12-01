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

describe('Removing a profile photo (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  const who: Record<string, { id: string; token: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (k: string) => ({ Authorization: `Bearer ${who[k].token}` });
  const stored = async (k: string) => (await prisma.user.findUniqueOrThrow({ where: { id: who[k].id } })).profileImage;

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Photo Org', name: 'Founder', email: 'ph-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'ph-admin@example.test' } });
    who.admin = { id: founder.id, token: (await api().post('/auth/login').send({ email: founder.email, password: PASSWORD })).body.accessToken };
    for (const [k, name] of [['emp', 'Photo Person'], ['other', 'Other Person']]) {
      const email = `ph-${k}@example.test`;
      const res = await api().post('/employees').set(as('admin')).send({ name, email, joiningDate: '2025-01-01', designation: 'Engineer' });
      expect(res.status).toBe(201);
      who[k] = { id: res.body.employee.id, token: (await api().post('/auth/login').send({ email, password: res.body.generatedPassword })).body.accessToken };
    }
  }, 180000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('the person sets a photo, then removes it: it is gone from the record and from /auth/me', async () => {
    await api().patch(`/employees/${who.emp.id}`).set(as('emp')).send({ profileImage: 'profile-photos/me.png' }).expect(200);
    expect(await stored('emp')).toBe('profile-photos/me.png');
    expect((await api().get('/auth/me').set(as('emp')).expect(200)).body.profileImage).toBeTruthy();

    await api().patch(`/employees/${who.emp.id}`).set(as('emp')).send({ profileImage: null }).expect(200);
    expect(await stored('emp')).toBeNull();
    expect((await api().get('/auth/me').set(as('emp')).expect(200)).body.profileImage ?? null).toBeNull();
  });

  it('removing it changes nothing else on the record', async () => {
    const before = await prisma.user.findUniqueOrThrow({ where: { id: who.emp.id } });
    await api().patch(`/employees/${who.emp.id}`).set(as('emp')).send({ profileImage: 'profile-photos/again.png' }).expect(200);
    await api().patch(`/employees/${who.emp.id}`).set(as('emp')).send({ profileImage: null }).expect(200);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: who.emp.id } });
    for (const k of ['name', 'email', 'designation', 'role', 'departmentId', 'isActive', 'contactNumber', 'employeeId'] as const) expect(after[k]).toEqual(before[k]);
  });

  it('someone else cannot remove another person’s photo', async () => {
    await api().patch(`/employees/${who.emp.id}`).set(as('emp')).send({ profileImage: 'profile-photos/keep.png' }).expect(200);
    await api().patch(`/employees/${who.emp.id}`).set(as('other')).send({ profileImage: null }).expect(403);
    expect(await stored('emp')).toBe('profile-photos/keep.png');
  });
});
