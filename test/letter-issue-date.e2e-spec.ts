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
const dmy = (day: string) => day.split('-').reverse().join('-');

describe("Letter issue date in the organisation's time zone (e2e)", () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let orgId = '';
  const people: Record<string, { id: string; token: string; email: string; password: string }> = {};
  const api = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${people[who].token}` });
  const url = (rest = '') => `/employees/${people.emp.id}/letters${rest}`;
  const signIn = async (who: string) => {
    people[who].token = (await api().post('/auth/login').send({ email: people[who].email, password: people[who].password })).body.accessToken;
  };
  const row = () => prisma.issuedLetter.findFirstOrThrow({ where: { employeeId: people.emp.id, key: 'offerLetter' } });
  const listed = async (who: string) =>
    (await api().get(url()).set(as(who)).expect(200)).body.find((l: { key: string }) => l.key === 'offerLetter').issuedOn as string;
  const pdfText = async (who: string) => {
    const res = await api().get(url('/offerLetter')).set(as(who)).buffer(true).parse((r, done) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    const parser = new PDFParse({ data: new Uint8Array(res.body as Buffer) });
    const { text } = await parser.getText();
    await parser.destroy();
    return { text, bytes: res.body as Buffer };
  };
  const preview = async () => (await api().get(url('/offerLetter/content')).set(as('admin')).expect(200)).body.body as string;
  const setZone = (timezone: string) => api().patch('/organizations/me').set(as('admin')).send({ timezone }).expect(200);

  beforeAll(async () => {
    const m: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await api().post('/auth/register').send({ organizationName: 'Date Org', name: 'Founder', email: 'ld-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    const founder = await prisma.user.findFirstOrThrow({ where: { email: 'ld-admin@example.test' } });
    orgId = founder.organizationId;
    people.admin = { id: founder.id, email: founder.email, password: PASSWORD, token: '' };
    await signIn('admin');
    const res = await api().post('/employees').set(as('admin')).send({ name: 'Date Person', email: 'ld-emp@example.test', joiningDate: '2025-01-01', designation: 'Engineer' });
    expect(res.status).toBe(201);
    people.emp = { id: res.body.employee.id, email: 'ld-emp@example.test', password: res.body.generatedPassword, token: '' };
    await signIn('emp');
    // The default offer letter states its own date in the wording, so the text and the header can be compared.
    await api().patch(url('/offerLetter/access')).set(as('admin')).send({ enabled: true }).expect(200);
    await api().put(url('/offerLetter/content')).set(as('admin')).send({ title: 'Offer', body: 'Dated {{issueDate}} for {{employeeName}}.' }).expect(200);
  }, 180000);

  afterAll(async () => {
    jest.useRealTimers();
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  // Only the clock is faked; timers keep running so the database and HTTP work.
  const atClock = async (iso: string) => {
    jest.useFakeTimers({
      now: new Date(iso),
      advanceTimers: true,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
    });
    await signIn('admin');
    await signIn('emp');
  };

  it.each([
    // zone, the moment of the first issue, the day it is there
    ['Asia/Kolkata', '2026-12-31T18:31:00.000Z', '2027-01-01'],
    ['America/New_York', '2027-01-01T04:59:00.000Z', '2026-12-31'],
    ['America/New_York', '2027-01-01T05:01:00.000Z', '2027-01-01'],
    ['Europe/London', '2027-07-15T22:59:00.000Z', '2027-07-15'],
    ['Europe/London', '2027-07-15T23:01:00.000Z', '2027-07-16'],
    ['Pacific/Auckland', '2026-12-31T11:01:00.000Z', '2027-01-01'],
  ])('%s, first issued at %s: every place says %s', async (zone, moment, day) => {
    await prisma.issuedLetter.deleteMany({ where: { employeeId: people.emp.id } });
    await prisma.auditLog.deleteMany({ where: { targetId: people.emp.id, action: 'LETTER_ISSUED' } });
    await atClock(moment);
    await setZone(zone);

    const first = await pdfText('admin');
    expect(first.text).toContain(`Date: ${dmy(day)}`);
    expect(first.text).toContain(`Dated ${dmy(day)} for Date Person.`);
    const saved = await row();
    // The saved value is the real moment, not a day moved into the zone.
    expect(Math.abs(saved.issuedAt.getTime() - Date.parse(moment))).toBeLessThan(60_000);
    expect(saved.documentNumber).toContain(`/${day.slice(0, 4)}/`);

    expect(await listed('admin')).toBe(day);
    expect(await listed('emp')).toBe(day);
    expect(await preview()).toContain(`Dated ${dmy(day)}`);
    // The employee's download is the issued copy itself; reading it changes nothing.
    expect((await pdfText('emp')).bytes.equals(first.bytes)).toBe(true);
    expect((await row()).issuedAt).toEqual(saved.issuedAt);
    jest.useRealTimers();
  }, 60000);

  it('reads a letter issued earlier by the zone, without touching what is saved', async () => {
    await signIn('admin');
    await signIn('emp');
    const issuedAt = new Date('2026-06-30T20:00:00.000Z');
    await prisma.issuedLetter.updateMany({ where: { employeeId: people.emp.id }, data: { issuedAt, pdfKey: null } });
    for (const [zone, day] of [['America/New_York', '2026-06-30'], ['Europe/London', '2026-06-30'], ['Asia/Kolkata', '2026-07-01']]) {
      await setZone(zone);
      expect(await listed('emp')).toBe(day);
      expect(await preview()).toContain(`Dated ${dmy(day)}`);
      await prisma.issuedLetter.updateMany({ where: { employeeId: people.emp.id }, data: { pdfKey: null } });
      expect((await pdfText('emp')).text).toContain(`Date: ${dmy(day)}`);
      expect((await row()).issuedAt).toEqual(issuedAt);
    }
  }, 60000);

  it('keeps the day HR typed, even far east of UTC', async () => {
    for (const zone of ['Pacific/Auckland', 'America/New_York', 'Asia/Kolkata']) {
      await setZone(zone);
      await api().patch(url('/offerLetter/issue-date')).set(as('admin')).send({ date: '2027-01-15' }).expect(200);
      expect(await listed('emp')).toBe('2027-01-15');
      expect(await preview()).toContain('Dated 15-01-2027');
      expect((await pdfText('emp')).text).toContain('Date: 15-01-2027');
      expect((await row()).issuedAt.toISOString()).toBe('2027-01-15T12:00:00.000Z');
    }
  }, 60000);

  it('uses the product default when the saved zone is not a real one', async () => {
    await prisma.organization.update({ where: { id: orgId }, data: { timezone: 'Not/AZone' } });
    await prisma.issuedLetter.updateMany({ where: { employeeId: people.emp.id }, data: { issuedAt: new Date('2026-06-30T20:00:00.000Z'), pdfKey: null } });
    expect(await listed('admin')).toBe('2026-07-01');
    expect((await pdfText('admin')).text).toContain('Date: 01-07-2026');
  }, 60000);
});
