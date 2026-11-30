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

interface AuthBody {
  accessToken: string;
}
interface DeclarationBody {
  id: string;
  employeeId: string;
  financialYear: string;
  status: string;
  section80C: number;
}

const PASSWORD = 'TestPass123!';

describe('Tax Declarations (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let hrId: string;
  let employeeToken: string;
  let employeeId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    prisma = app.get(PrismaService);

    await request(app.getHttpServer()).post('/auth/register').send({
      organizationName: 'Tax Declarations E2E Org',
      name: 'Founder',
      email: 'taxdecl-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'taxdecl-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'taxdecl-e2e-hr@example.test',
        role: 'HR',
      });
    hrId = (hrCreate.body as { employee: { id: string } }).employee.id;
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'taxdecl-e2e-hr@example.test',
        password: (hrCreate.body as { generatedPassword: string })
          .generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Plain Employee', email: 'taxdecl-e2e-emp@example.test' });
    const empBody = empCreate.body as {
      employee: { id: string };
      generatedPassword: string;
    };
    employeeId = empBody.employee.id;
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'taxdecl-e2e-emp@example.test',
        password: empBody.generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "employee_tax_declarations", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('EMPLOYEE creates their own declaration; status stays DRAFT even if they try to set it', async () => {
    const res = await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ financialYear: '2026-27', section80C: 50000, status: 'VERIFIED' })
      .expect(201);
    const body = res.body as DeclarationBody;
    expect(body.employeeId).toBe(employeeId);
    expect(body.status).toBe('DRAFT');
    expect(body.section80C).toBe(50000);
  });

  it('EMPLOYEE can view their own declaration; GET ignores an employeeId query param for EMPLOYEE callers', async () => {
    const res = await request(app.getHttpServer())
      .get('/tax-declarations')
      .query({ employeeId: 'someone-else', financialYear: '2026-27' })
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (res.body as { declaration: DeclarationBody }).declaration.employeeId,
    ).toBe(employeeId);
  });

  it('lists the previous and current financial year for the pickers, never the next one', async () => {
    const res = await request(app.getHttpServer())
      .get('/tax-declarations/financial-years')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    const body = res.body as { current: string; years: string[] };
    expect(body.years).toHaveLength(2);
    expect(body.years[1]).toBe(body.current);
    // Consecutive years, e.g. 2025-26 then 2026-27.
    const [first, second] = body.years.map((y) => Number(y.slice(0, 4)));
    expect(second).toBe(first + 1);
  });

  it("HR editing the EMPLOYEE's declaration can set status to VERIFIED", async () => {
    const res = await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', status: 'VERIFIED' })
      .expect(201);
    expect((res.body as DeclarationBody).status).toBe('VERIFIED');
  });

  it("HR/Admin cannot enter or change another employee's investment figures (view-only), only status and Section 89 relief", async () => {
    await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', section80C: 150000 })
      .expect(403);
    await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', regimeChosen: 'OLD' })
      .expect(403);
    const res = await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', section89Relief: 1000 })
      .expect(201);
    expect((res.body as DeclarationBody).section80C).toBe(50000); // untouched
  });

  it("an Admin can edit their own declaration even after submitting it, and can edit an employee's figures, without HR", async () => {
    const post = (body: object) =>
      request(app.getHttpServer())
        .post('/tax-declarations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(body);
    // A regime has to be saved before anything can be submitted.
    await post({ financialYear: '2026-27', section80C: 10000, submit: true }).expect(400);
    await post({ financialYear: '2026-27', regimeChosen: 'NEW' }).expect(201);
    await post({
      financialYear: '2026-27',
      section80C: 10000,
      submit: true,
    }).expect(201);
    const edited = await post({
      financialYear: '2026-27',
      section80C: 20000,
    }).expect(201);
    expect((edited.body as DeclarationBody).section80C).toBe(20000);
    const others = await post({
      employeeId,
      financialYear: '2026-27',
      section80C: 60000,
    }).expect(201);
    expect((others.body as DeclarationBody).section80C).toBe(60000);
  });

  it("a MANAGER cannot verify or set Section 89 relief on someone else's declaration", async () => {
    const create = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Tax Manager',
        email: 'taxdecl-e2e-mgr@example.test',
        role: 'MANAGER',
      });
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'taxdecl-e2e-mgr@example.test',
        password: (create.body as { generatedPassword: string })
          .generatedPassword,
      });
    const managerToken = (login.body as AuthBody).accessToken;
    await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        employeeId,
        financialYear: '2026-27',
        status: 'VERIFIED',
        section89Relief: 100000,
      })
      .expect(403);
  });

  it("HR editing their OWN declaration (by passing their own id) cannot self-verify, even though they're HR", async () => {
    const res = await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId: hrId, financialYear: '2026-27', status: 'VERIFIED' })
      .expect(201);
    expect((res.body as DeclarationBody).status).not.toBe('VERIFIED');
  });

  it('one declaration per employee per financial year (unique upsert, not duplicate rows)', async () => {
    // By this point the employee's FY 2026-27 declaration is already
    // VERIFIED (set by HR two tests up), so the employee's own POST is
    // correctly locked out (see upsert()'s "already submitted" guard
    // above) — post again as HR instead, which is exactly the "edit
    // someone else's declaration" path that stays open regardless of
    // status, to confirm the upsert still targets the same row.
    await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', section89Relief: 2000 })
      .expect(201);

    const count = await prisma.employeeTaxDeclaration.count({
      where: { employeeId, financialYear: '2026-27' },
    });
    expect(count).toBe(1);
  });

  it('investment proofs: uploaded with the declaration, still changeable after submitting, final once verified', async () => {
    const emp = await prisma.user.findUniqueOrThrow({
      where: { id: employeeId },
    });
    const key = `${emp.organizationId}/tax-proofs/rent-receipts.pdf`;
    const save = (body: object) =>
      request(app.getHttpServer())
        .post('/tax-declarations')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ financialYear: '2026-27', ...body });
    // Earlier tests left this declaration verified: HR reopens it first.
    await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', status: 'DRAFT' })
      .expect(201);
    // Another organisation's file, or an unknown section, is refused.
    await save({
      proofs: [
        {
          section: 'HRA',
          fileUrl: '11111111-2222-3333-4444-555555555555/x.pdf',
          fileName: 'x.pdf',
        },
      ],
    }).expect(400);
    await save({
      proofs: [{ section: 'NOPE', fileUrl: key, fileName: 'r.pdf' }],
    }).expect(400);

    const res = await save({
      proofs: [{ section: 'HRA', fileUrl: key, fileName: 'Rent receipts.pdf' }],
    }).expect(201);
    const proofs = (
      res.body as { proofs: { fileName: string; viewUrl: string }[] }
    ).proofs;
    expect(proofs).toHaveLength(1);
    expect(proofs[0].fileName).toBe('Rent receipts.pdf');
    expect(proofs[0].viewUrl).toMatch(/^\/files\//);

    // After submitting, the figures are locked but proofs can still be added. (A saved regime is needed to submit.)
    await save({ regimeChosen: 'NEW' }).expect(201);
    await save({ submit: true }).expect(201);
    await save({
      proofs: [
        { section: 'HRA', fileUrl: key, fileName: 'Rent receipts.pdf' },
        {
          section: '80C',
          fileUrl: `${emp.organizationId}/tax-proofs/ppf.pdf`,
          fileName: 'PPF.pdf',
        },
      ],
    }).expect(201);
    await save({ section80C: 1 }).expect(400);

    // Verified by HR: the proofs are final too.
    await request(app.getHttpServer())
      .post('/tax-declarations')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ employeeId, financialYear: '2026-27', status: 'VERIFIED' })
      .expect(201);
    await save({ proofs: [] }).expect(400);
    const read = await request(app.getHttpServer())
      .get('/tax-declarations')
      .query({ financialYear: '2026-27' })
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(
      (read.body as { declaration: { proofs: unknown[] } }).declaration.proofs,
    ).toHaveLength(2);
  });
});
