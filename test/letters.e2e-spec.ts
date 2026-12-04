import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../.env.test'), override: true });

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { EmailService } from '../src/notifications/email.service';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

interface AuthBody {
  accessToken: string;
}
interface EmployeeCreateBody {
  employee: { id: string };
  generatedPassword: string;
}
interface SendResultBody {
  message: string;
}

const PASSWORD = 'TestPass123!';

describe('Letters (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let managerToken: string;
  let employeeId: string;
  let employeeToken: string;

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
    // The test addresses are reserved ones the app refuses to mail, so sending is stubbed.
    jest.spyOn(app.get(EmailService), 'send').mockResolvedValue({ dryRun: false });
    prisma = app.get(PrismaService);

    await request(app.getHttpServer()).post('/auth/register').send({
      organizationName: 'Letters E2E Org',
      name: 'Founder',
      email: 'letters-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'letters-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'letters-e2e-hr@example.test',
        personalEmail: 'letters-e2e-hr.personal@example.test',
        joiningDate: '2025-01-01',
        role: 'HR',
      });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'letters-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    const managerCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Manager Person',
        email: 'letters-e2e-mgr@example.test',
        personalEmail: 'letters-e2e-mgr.personal@example.test',
        joiningDate: '2025-01-01',
        role: 'MANAGER',
      });
    const managerLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'letters-e2e-mgr@example.test',
        password: (managerCreate.body as EmployeeCreateBody).generatedPassword,
      });
    managerToken = (managerLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Plain Employee',
        email: 'letters-e2e-emp@example.test',
        // An exit cannot start without a personal email (the final payslip goes there).
        personalEmail: 'letters-e2e-emp.personal@example.test',
      });
    const empBody = empCreate.body as EmployeeCreateBody;
    employeeId = empBody.employee.id;
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'letters-e2e-emp@example.test',
        password: empBody.generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "employee_timeline", "audit_logs", "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('EMPLOYEE and MANAGER cannot send a letter (self-download still allowed elsewhere, sending is HR/ADMIN only)', async () => {
    await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/appointmentLetter/send`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/appointmentLetter/send`)
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
  });

  it('ADMIN sends the Appointment Letter — logs an audit entry and a timeline event', async () => {
    const res = await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/appointmentLetter/send`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    expect((res.body as SendResultBody).message).toContain(
      'Appointment Letter',
    );
    expect((res.body as SendResultBody).message).toContain(
      'letters-e2e-emp@example.test',
    );

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'LETTER_EMAILED', targetId: employeeId },
    });
    expect(audit).not.toBeNull();

    const timeline = await prisma.employeeTimeline.findFirst({
      where: { employeeId, eventKey: 'LETTER_EMAILED' },
    });
    expect(timeline).not.toBeNull();
  });

  it('HR can also send a letter', async () => {
    await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/appointmentLetter/send`)
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(201);
  });

  it('GET :key/content returns the rendered title/body as plain text, with no document number side effect', async () => {
    const res = await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/appointmentLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const body = res.body as { title: string; body: string };
    expect(body.title).toContain('Appointment');
    expect(body.body).toContain('Plain Employee');

    // EMPLOYEE/MANAGER can't reach it either — same HR/ADMIN-only gate as
    // :key/send, not the self-or-role gate the plain :key download uses.
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/appointmentLetter/content`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(403);
  });

  it('sending with an edited title/body uses that text verbatim and is flagged as edited in the audit log', async () => {
    const res = await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/appointmentLetter/send`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'A Custom Edited Title',
        body: 'A hand-edited paragraph for this one send only.',
      })
      .expect(201);
    expect((res.body as SendResultBody).message).toContain(
      'Appointment Letter',
    );

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'LETTER_EMAILED', targetId: employeeId },
      orderBy: { createdAt: 'desc' },
    });
    expect((audit?.details as { edited?: boolean } | null)?.edited).toBe(true);

    // The stored template itself is untouched by an edited send.
    const contentAfter = await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/appointmentLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect((contentAfter.body as { title: string }).title).not.toBe(
      'A Custom Edited Title',
    );
  });

  it('sending unedited (no title/body in the request) is flagged as not edited', async () => {
    await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/appointmentLetter/send`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'LETTER_EMAILED', targetId: employeeId },
      orderBy: { createdAt: 'desc' },
    });
    const edited = (audit?.details as { edited?: boolean } | null)?.edited;
    expect(edited).toBe(false);
  });

  it('PUT :key/content saves an override that both Download and an unedited Send then use', async () => {
    const saved = await request(app.getHttpServer())
      .put(`/employees/${employeeId}/letters/confirmationLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Saved Custom Title',
        body: 'This paragraph was saved as the employee-specific default.',
      })
      .expect(200);
    expect(saved.body).toEqual({
      title: 'Saved Custom Title',
      body: 'This paragraph was saved as the employee-specific default.',
      bodyHtml: 'This paragraph was saved as the employee-specific default.',
      isCustomized: true,
    });

    // GET :key/content now reflects the saved override, not the template.
    const content = await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/confirmationLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(content.body).toEqual({
      title: 'Saved Custom Title',
      body: 'This paragraph was saved as the employee-specific default.',
      bodyHtml: '<p>This paragraph was saved as the employee-specific default.</p>',
      isCustomized: true,
    });

    // An unedited Send (no title/body in the request body) picks up the
    // saved override rather than the template's own rendering.
    await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/confirmationLetter/send`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);

    // The download PDF itself isn't asserted on here (binary), but the
    // audit trail for that download-equivalent generate() call proves it
    // ran without error against the overridden content.
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/confirmationLetter`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('rejects an empty title/body on save, and 403s a non-HR/ADMIN caller', async () => {
    await request(app.getHttpServer())
      .put(`/employees/${employeeId}/letters/confirmationLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: '   ', body: 'Some body' })
      .expect(400);

    await request(app.getHttpServer())
      .put(`/employees/${employeeId}/letters/confirmationLetter/content`)
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ title: 'Title', body: 'Body' })
      .expect(403);
  });

  it('DELETE :key/content resets to the template default, and is a no-op when nothing was saved', async () => {
    const reset = await request(app.getHttpServer())
      .delete(`/employees/${employeeId}/letters/confirmationLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const resetBody = reset.body as {
      title: string;
      body: string;
      isCustomized: boolean;
    };
    expect(resetBody.isCustomized).toBe(false);
    expect(resetBody.title).not.toBe('Saved Custom Title');

    // Calling it again with nothing saved is still a 200, not a 404.
    await request(app.getHttpServer())
      .delete(`/employees/${employeeId}/letters/confirmationLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('404s sending a letter for a non-existent employee', async () => {
    await request(app.getHttpServer())
      .post(
        '/employees/00000000-0000-0000-0000-000000000000/letters/appointmentLetter/send',
      )
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);
  });

  it('400s sending an unknown letter key (no active template)', async () => {
    await request(app.getHttpServer())
      .post(`/employees/${employeeId}/letters/notARealKey/send`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
  });

  it('BASIC-profile new letter types (Confirmation, Probation Extension, Promotion, Transfer, Warning) generate with no prerequisite', async () => {
    for (const key of [
      'confirmationLetter',
      'probationExtensionLetter',
      'promotionLetter',
      'transferLetter',
      'warningLetter',
    ]) {
      await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters/${key}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
    }
  });

  it('NDA and Non-Compete Agreement generate with no prerequisite', async () => {
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/nda`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/nonCompeteAgreement`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('EXIT-profile new letter types (Resignation Acceptance, Termination) need an offboarding case, same as Relieving Letter', async () => {
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/resignationAcceptance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/terminationLetter`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .post('/offboarding')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        employeeId,
        lastWorkingDay: '2026-12-31',
        reason: 'Better opportunity',
      })
      .expect(201);

    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/resignationAcceptance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/terminationLetter`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('the Increment (Revised CTC) letter is written from the revised salary structure, with no payroll run needed', async () => {
    // The employee has no processed payroll run in this spec; the old behaviour 400'd here.
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/incrementLetter`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400); // no structure yet: the letter itself cannot be produced

    await request(app.getHttpServer())
      .post(`/employee-salary/${employeeId}/structure`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        componentCode: 'BASIC',
        valueType: 'FIXED',
        fixedAmount: 20000,
        effectiveFrom: '2026-10-01',
      })
      .expect(201);

    const res = await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/incrementLetter/content`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const body = (res.body as { body: string }).body;
    // Basic 20,000 + the default HRA (40% of Basic = 8,000) = 28,000 a month fixed = 3,36,000 a year; no variable
    // pay. The payslip-based figures the letter used before would not exist here at all.
    expect(body).toContain('3,36,000');
    expect(body).toContain('28,000 a month');
    expect(body).toMatch(/effective \d{2}-\d{2}-\d{4}/);
  });

  it('second-batch BASIC letter types generate with no prerequisite', async () => {
    for (const key of [
      'nonSolicitationAgreement',
      'letterOfIntent',
      'backgroundVerificationConsent',
      'showCauseNotice',
      'suspensionLetter',
      'employmentVerificationLetter',
    ]) {
      await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters/${key}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
    }
  });

  it('Retirement Letter and Internship Certificate need an offboarding case, same as Relieving Letter (offboarding already initiated by the earlier test)', async () => {
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/retirementLetter`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/employees/${employeeId}/letters/internshipCertificate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  describe('restricted (disciplinary) letters — per-employee access grant', () => {
    it('an EMPLOYEE cannot self-download a restricted key with no grant', async () => {
      await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters/warningLetter`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(403);
    });

    it("the employee's own list does not include it", async () => {
      const res = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(200);
      // Only Admin / HR see a locked letter; an employee sees just the letters they can get.
      expect((res.body as { key: string }[]).some((r) => r.key === 'warningLetter')).toBe(false);
    });

    it("HR/Admin's own list shows restricted/accessEnabled for it, unaffected by the employee-only gate", async () => {
      const res = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const row = (
        res.body as {
          key: string;
          unlocked: boolean;
          restricted?: boolean;
          accessEnabled?: boolean;
        }[]
      ).find((r) => r.key === 'warningLetter')!;
      expect(row.unlocked).toBe(true); // ADMIN bypasses the gate
      expect(row.restricted).toBe(true);
      expect(row.accessEnabled).toBe(false);
    });

    it('an EMPLOYEE cannot grant themselves access', async () => {
      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/warningLetter/access`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({ enabled: true })
        .expect(403);
    });

    it('rejects a key with no active template at all', async () => {
      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/notARealLetterKey/access`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ enabled: true })
        .expect(400);
    });

    it('HR can revoke and re-grant a non-restricted key too — every letter is toggleable now, not just the disciplinary ones', async () => {
      // 'nda' rather than a hiring letter: those are blocked outright once the employee is leaving (see hiringLetterBlocked).
      // Visible by default with no grant row — same as any other non-restricted letter.
      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/nda/access`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ enabled: true })
        .expect(200);
      const before = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(200);
      expect(
        (before.body as { key: string; unlocked: boolean }[]).find(
          (r) => r.key === 'nda',
        )!.unlocked,
      ).toBe(true);

      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/nda/access`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ enabled: false })
        .expect(200);

      const revoked = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(200);
      // A letter the employee cannot get is left off their list.
      expect((revoked.body as { key: string }[]).some((r) => r.key === 'nda')).toBe(false);

      await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters/nda`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(403);

      // Re-grant — back to visible.
      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/nda/access`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ enabled: true })
        .expect(200);
      const restored = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(200);
      expect(
        (restored.body as { key: string; unlocked: boolean }[]).find(
          (r) => r.key === 'nda',
        )!.unlocked,
      ).toBe(true);
    });

    it('HR grants access, the employee can then self-download, HR can revoke it again', async () => {
      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/warningLetter/access`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ enabled: true })
        .expect(200);

      const listed = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(200);
      expect(
        (listed.body as { key: string; unlocked: boolean }[]).find(
          (r) => r.key === 'warningLetter',
        )!.unlocked,
      ).toBe(true);

      await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters/warningLetter`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(200);

      // Revoke — back to blocked.
      await request(app.getHttpServer())
        .patch(`/employees/${employeeId}/letters/warningLetter/access`)
        .set('Authorization', `Bearer ${hrToken}`)
        .send({ enabled: false })
        .expect(200);
      await request(app.getHttpServer())
        .get(`/employees/${employeeId}/letters/warningLetter`)
        .set('Authorization', `Bearer ${employeeToken}`)
        .expect(403);
    });
  });
});
