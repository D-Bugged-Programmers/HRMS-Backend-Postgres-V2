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
import { ModuleAccessService } from '../src/module-access/module-access.service';

const PASSWORD = 'TestPass123!';
const EMAIL = 'company-order-e2e-admin@example.test';
const FLAG = 'feature.sister_companies';

// The employee list order with sister companies: Main company, then each sister company as created, by employee ID inside.
describe('Employee list company order (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;
  let organizationId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const reg = await request(app.getHttpServer()).post('/auth/register').send({ organizationName: 'Company Order E2E', name: 'Founder', email: EMAIL, password: PASSWORD });
    organizationId = (reg.body as { organizationId: string }).organizationId;
    token = ((await request(app.getHttpServer()).post('/auth/login').send({ email: EMAIL, password: PASSWORD })).body as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it('orders by company, then employee ID, across pages', async () => {
    await prisma.ccFeatureFlag.upsert({ where: { key: FLAG }, update: { status: 'ACTIVE' }, create: { key: FLAG, status: 'ACTIVE', defaultValue: false } });
    await prisma.ccFlagOverride.create({ data: { organizationId, flagKey: FLAG, value: true } });
    app.get(ModuleAccessService).clear();

    // Created in this order, with names that sort the other way round.
    const first = await prisma.companyBrand.create({ data: { organizationId, name: 'Zed Sister' } });
    const second = await prisma.companyBrand.create({ data: { organizationId, name: 'Alpha Sister' } });
    const add = (employeeId: string, brandId: string | null) =>
      prisma.user.create({ data: { organizationId, brandId, employeeId, name: employeeId, email: `${employeeId.toLowerCase()}-co@example.test`, password: 'x' } });
    await prisma.user.updateMany({ where: { organizationId }, data: { employeeId: 'M1000' } });
    await add('A0001', second.id);
    await add('B0010', first.id);
    await add('B0002', first.id);
    await add('M1002', null);
    await add('M1001', null);

    const page = async (n: number, limit: number) =>
      ((await request(app.getHttpServer()).get(`/employees?page=${n}&limit=${limit}`).set('Authorization', `Bearer ${token}`).expect(200)).body as { data: { employeeId: string }[]; total: number });
    const all = await page(1, 100);
    expect(all.data.map((e) => e.employeeId)).toEqual(['M1000', 'M1001', 'M1002', 'B0002', 'B0010', 'A0001']);
    expect((await page(2, 4)).data.map((e) => e.employeeId)).toEqual(['B0010', 'A0001']);
    expect(all.total).toBe(6);
  });
});
