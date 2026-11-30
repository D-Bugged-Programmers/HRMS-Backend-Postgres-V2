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
describe('Ask HR holiday answers (e2e)', () => {
  let app: INestApplication<App>; let prisma: PrismaService; let org: string; let token: string; let deptId: string; let empPassword: string;
  const api = () => request(app.getHttpServer());
  const ask = async (q: string) => (await api().get('/ask-hr').query({ q }).set({ Authorization: `Bearer ${token}` }).expect(200)).body.cards as any[];

  beforeAll(async () => {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); app.use(cookieParser()); app.useGlobalPipes(createValidationPipe()); await app.init(); prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Hol Org', name: 'Founder', email: 'hol-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const f = await prisma.user.findFirstOrThrow({ where: { email: 'hol-admin@example.test' } }); org = f.organizationId;
    const adminTok = (await api().post('/auth/login').send({ email: 'hol-admin@example.test', password: PASSWORD })).body.accessToken;
    deptId = (await api().post('/departments').set({ Authorization: `Bearer ${adminTok}` }).send({ name: 'Ops', code: 'OPS' })).body.id;
    const r = await api().post('/employees').set({ Authorization: `Bearer ${adminTok}` }).send({ name: 'Hol Person', email: 'hol-emp@example.test', joiningDate: '2024-01-01', departmentId: deptId });
    expect(r.status).toBe(201);
    empPassword = r.body.generatedPassword;
    const h = (name: string, date: string, departmentId: string | null = null) => ({ organizationId: org, name, date, year: Number(date.slice(0, 4)), departmentId, type: 'COMPANY', isOptional: false, isActive: true });
    await prisma.holiday.createMany({ data: [
      h('Diwali', '2027-11-10'), h('Diwali', '2027-11-11'),
      h('Diwali', '2027-11-10', deptId),            // the same day again, for the employee's department
      h('Christmas', '2027-12-25'), h('Gandhi Jayanti', '2027-10-02'),
    ] as never });
    // The company's holiday list, as text extracted from an uploaded PDF table.
    await prisma.$executeRaw`INSERT INTO policy_documents (id, "organizationId", title, category, "docType", "fileUrl", "fileName", "contentText", "isPublished", "updatedAt", "createdAt")
      VALUES (gen_random_uuid()::text, ${org}, 'Holiday List 2027', 'General', 'PDF', 'x/holidays.pdf', 'holidays.pdf',
      'Holiday List 2027 Sr.No. Date Day Description', true, now(), now())`;
  }, 180000);
  afterAll(async () => { await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE'); await app.close(); });

  const NOW = new Date('2027-10-15T06:00:00Z');
  const KEEP = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const;
  const at = async <T>(fn: () => Promise<T>) => { jest.useFakeTimers({ now: NOW, doNotFake: [...KEEP] }); try { token = (await api().post('/auth/login').send({ email: 'hol-emp@example.test', password: empPassword })).body.accessToken; return await fn(); } finally { jest.useRealTimers(); } };

  it('Diwali: one entry with both days, DD-MM-YYYY, a plain answer, and no raw table header', async () => {
    const cards = await at(() => ask('Is Diwali a holiday?'));
    const holiday = cards.find((c) => c.kind === 'holiday');
    expect(holiday.items).toHaveLength(1);
    expect(holiday.items[0]).toMatchObject({ name: 'Diwali', dates: ['2027-11-10', '2027-11-11'], dateText: '10-11-2027 to 11-11-2027, 2 days' });
    expect(holiday.summary).toBe('Diwali is a holiday: 10-11-2027 to 11-11-2027, 2 days.');
    const policy = cards.find((c) => c.kind === 'policy');
    expect(JSON.stringify(policy?.hits ?? [])).not.toMatch(/Sr\.No/i);
    expect((policy?.hits ?? []).length).toBe(0);
  });
  it('a single-day holiday reads as one date', async () => {
    const holiday = (await at(() => ask('Is Christmas a holiday?'))).find((c) => c.kind === 'holiday');
    expect(holiday.items).toEqual([expect.objectContaining({ name: 'Christmas', dateText: '25-12-2027' })]);
    expect(holiday.summary).toBe('Christmas is a holiday: 25-12-2027.');
  });
  it('a general question lists the upcoming holidays once each, formatted, with no summary claim', async () => {
    const holiday = (await at(() => ask('upcoming holidays'))).find((c) => c.kind === 'holiday');
    expect(holiday.summary).toBeUndefined();
    expect(holiday.items.map((i: any) => i.name)).toEqual(['Diwali', 'Christmas']);
    for (const i of holiday.items) expect(i.dateText).toMatch(/\d{2}-\d{2}-\d{4}/);
  });
  it('a holiday that is not in the calendar says so by showing nothing', async () => {
    const cards = await at(() => ask('Is Holi a holiday?'));
    const holiday = cards.find((c) => c.kind === 'holiday');
    expect(holiday?.summary).toBeUndefined();
  });
});
