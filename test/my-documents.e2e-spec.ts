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
import { NewEmailRemindersService } from '../src/scheduled-reminders/new-email-reminders.service';
import { MissingDocumentsReminderService } from '../src/scheduled-reminders/missing-documents-reminder.service';

const PASSWORD = 'TestPass123!';
interface Requirement { id: string; name: string; isMandatory: boolean }
interface Doc { id: string; docType: string; status: string; fileName: string; reviewReason: string | null }

// What My Documents is built from (the requirement list and the person's uploads), and that the notices agree with it.
describe('My Documents requirements, review and reminders (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let organizationId: string;
  let adminToken: string;
  let token: string;
  let me: string;
  let files = 0;

  const api = () => request(app.getHttpServer());
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const login = async (email: string, password: string) => ((await api().post('/auth/login').send({ email, password })).body as { accessToken: string }).accessToken;
  const requirements = async () => ((await api().get('/documents/requirements').set(auth(token)).expect(200)).body as { data: Requirement[] }).data;
  const setMandatory = async (name: string, isMandatory: boolean) => {
    const r = (await requirements()).find((x) => x.name === name)!;
    await api().patch(`/documents/requirements/${r.id}`).set(auth(adminToken)).send({ isMandatory }).expect(200);
  };
  const upload = async (docType: string) =>
    (await api().post(`/employees/${me}/documents`).set(auth(token)).send({ docType, fileName: `scan-${++files}.pdf`, fileUrl: `${organizationId}/documents/scan-${files}.pdf` }).expect(201)).body as Doc;
  const review = (doc: Doc, status: string, reason?: string) =>
    api().patch(`/employees/${me}/documents/${doc.id}/review`).set(auth(adminToken)).send({ status, reason }).expect(200);
  const mine = async () => (await api().get(`/employees/${me}/documents`).set(auth(token)).expect(200)).body as Doc[];
  const progress = async () => {
    const res = await api().get('/employees/onboarding-documents').set(auth(adminToken)).expect(200);
    return (res.body as { data: { employeeId: string; required: number; approved: number; pending: number; rejected: number; missing: number }[] }).data.find((r) => r.employeeId === me);
  };
  // Both weekly reminders, run now; returns what this employee was told by each (null: nothing sent).
  const reminders = async () => {
    await prisma.notification.deleteMany({ where: { userId: me } });
    await app.get(NewEmailRemindersService).onboardingForOrg(organizationId);
    await app.get(MissingDocumentsReminderService).remindForOrg(organizationId, '2026-11-30');
    const sent = await prisma.notification.findMany({ where: { userId: me } });
    return {
      onboarding: sent.find((n) => n.title === 'Please complete your onboarding')?.message ?? null,
      missing: sent.find((n) => / required document\(s\) still missing/.test(n.title))?.message ?? null,
    };
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);

    await api().post('/auth/register').send({ organizationName: 'My Documents E2E Org', name: 'Founder', email: 'md-admin@example.test', password: PASSWORD });
    await prisma.$executeRawUnsafe(`UPDATE "organizations" SET "platformStatus" = 'ACTIVE', "isActive" = true`);
    await prisma.$executeRawUnsafe(`UPDATE "users" SET "isActive" = true, "emailVerified" = true`);
    adminToken = await login('md-admin@example.test', PASSWORD);
    organizationId = (await prisma.user.findFirstOrThrow({ where: { email: 'md-admin@example.test' } })).organizationId;
    const res = await api().post('/employees').set(auth(adminToken)).send({ name: 'New Joiner', email: 'md-joiner@example.test', joiningDate: '2026-11-01' }).expect(201);
    const body = res.body as { employee: { id: string }; generatedPassword: string };
    me = body.employee.id;
    token = await login('md-joiner@example.test', body.generatedPassword);
    await prisma.user.update({ where: { id: me }, data: { employmentStatus: 'ONBOARDING' } });
  }, 120000);

  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "refresh_tokens", "users", "organizations" RESTART IDENTITY CASCADE');
    await app.close();
  });

  it('a new company starts with ten document types, none mandatory, and the reminders ask for no documents', async () => {
    const list = await requirements();
    expect(list).toHaveLength(10);
    expect(list.filter((r) => r.isMandatory)).toEqual([]);
    const told = await reminders();
    expect(told.onboarding).toBe('Your onboarding is not finished yet. Complete your profile details.');
    expect(told.missing).toBeNull();
  });

  it('only HR/Admin can change what is required or review a document', async () => {
    const r = (await requirements())[0];
    await api().patch(`/documents/requirements/${r.id}`).set(auth(token)).send({ isMandatory: true }).expect(403);
    const doc = await upload('Salary Slips');
    await api().patch(`/employees/${me}/documents/${doc.id}/review`).set(auth(token)).send({ status: 'APPROVED' }).expect(403);
  });

  it('marking documents mandatory shows at once in the list, onboarding progress and both reminders', async () => {
    await setMandatory('PAN Card', true);
    await setMandatory('Aadhaar Card', true);
    expect((await requirements()).filter((r) => r.isMandatory).map((r) => r.name).sort()).toEqual(['Aadhaar Card', 'PAN Card']);
    expect(await progress()).toMatchObject({ required: 2, missing: 2 });
    const told = await reminders();
    for (const message of [told.onboarding!, told.missing!]) {
      expect(message).toContain('PAN Card');
      expect(message).toContain('Aadhaar Card');
      expect(message).not.toContain('Passport');
    }
  });

  it('an upload waits for review and is no longer asked for', async () => {
    const pan = await upload('PAN Card');
    expect(pan.status).toBe('PENDING');
    expect(await progress()).toMatchObject({ pending: 1, missing: 1 });
    const told = await reminders();
    expect(told.onboarding).not.toContain('PAN Card');
    expect(told.missing).toBe('Please upload: Aadhaar Card.');
  });

  it('a rejection names the document, gives the reason, asks for it again, and the reminders ask again', async () => {
    const aadhaar = await upload('Aadhaar Card');
    await prisma.notification.deleteMany({ where: { userId: me } });
    await review(aadhaar, 'REJECTED', 'The photo is blurred.');
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: me, title: 'Document Rejected' } });
    expect(notice.message).toBe(`Your Aadhaar Card document "${aadhaar.fileName}" has been rejected. Reason: The photo is blurred. Please upload your Aadhaar Card again.`);
    expect(await progress()).toMatchObject({ pending: 1, rejected: 1, missing: 0 });
    const told = await reminders();
    expect(told.onboarding).toContain('upload these rejected documents again: Aadhaar Card');
    expect(told.missing).toBe('Please upload: Aadhaar Card.');
  });

  it('a re-upload is a new record, listed before the rejected one, which is kept', async () => {
    const again = await upload('Aadhaar Card');
    const rows = (await mine()).filter((d) => d.docType === 'Aadhaar Card');
    expect(rows.map((d) => d.status)).toEqual(['PENDING', 'REJECTED']);
    expect(rows[0].id).toBe(again.id);
    expect(rows[1].reviewReason).toBe('The photo is blurred.');
    expect(await progress()).toMatchObject({ pending: 2, rejected: 0 });
    expect((await reminders()).missing).toBeNull();
  });

  it('verification is per document', async () => {
    const [aadhaar] = (await mine()).filter((d) => d.docType === 'Aadhaar Card');
    await review(aadhaar, 'APPROVED');
    expect((await mine()).filter((d) => d.status === 'APPROVED').map((d) => d.id)).toEqual([aadhaar.id]);
    expect(await progress()).toMatchObject({ approved: 1, pending: 1 });
    const [pan] = (await mine()).filter((d) => d.docType === 'PAN Card');
    await review(pan, 'APPROVED');
    expect(await progress()).toMatchObject({ approved: 2, pending: 0, missing: 0 });
    // Every optional document is still not uploaded (bar the one from the permission test), and nothing asks for them.
    expect((await reminders()).missing).toBeNull();
  });

  it('Optional to Required and back is followed by the list and the reminders', async () => {
    await setMandatory('Passport', true);
    expect(await progress()).toMatchObject({ required: 3, missing: 1 });
    let told = await reminders();
    expect(told.onboarding).toContain('upload these required documents: Passport');
    expect(told.missing).toBe('Please upload: Passport.');
    await setMandatory('Passport', false);
    expect(await progress()).toMatchObject({ required: 2, missing: 0 });
    told = await reminders();
    expect(told.onboarding ?? '').not.toContain('Passport');
    expect(told.missing).toBeNull();
  });
});
