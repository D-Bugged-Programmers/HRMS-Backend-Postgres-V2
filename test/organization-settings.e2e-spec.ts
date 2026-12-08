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
interface EmployeeCreateBody {
  employee: { id: string };
  generatedPassword: string;
}
interface OrgSettingsBody {
  isInitialized: boolean;
  setupStep: number;
  canEdit?: boolean;
  companyName: string | null;
  legalName?: string | null;
  gstin: string | null;
  pan?: string | null;
  signatories?: unknown[];
  sealUrl?: string | null;
  customEmployeeTypes?: unknown[];
  initializedAt?: string | null;
  watermarkLogo?: boolean;
}
interface PreviewBody {
  preview: string;
}
interface ErrorBody {
  message: string;
}

const PASSWORD = 'TestPass123!';

describe('Organization Settings / Setup Wizard (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  let adminToken: string;
  let hrToken: string;
  let employeeToken: string;
  let organizationId: string;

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
      organizationName: 'Org Settings E2E Org',
      name: 'Founder',
      email: 'orgset-e2e-admin@example.test',
      password: PASSWORD,
    });
    const adminLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'orgset-e2e-admin@example.test', password: PASSWORD });
    adminToken = (adminLogin.body as AuthBody).accessToken;
    const admin = await prisma.user.findFirstOrThrow({
      where: { email: 'orgset-e2e-admin@example.test' },
    });
    organizationId = admin.organizationId;

    const hrCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'HR Person',
        email: 'orgset-e2e-hr@example.test',
        role: 'HR',
      });
    const hrLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'orgset-e2e-hr@example.test',
        password: (hrCreate.body as EmployeeCreateBody).generatedPassword,
      });
    hrToken = (hrLogin.body as AuthBody).accessToken;

    const empCreate = await request(app.getHttpServer())
      .post('/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Plain Employee', email: 'orgset-e2e-emp@example.test' });
    const empLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'orgset-e2e-emp@example.test',
        password: (empCreate.body as EmployeeCreateBody).generatedPassword,
      });
    employeeToken = (empLogin.body as AuthBody).accessToken;
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "refresh_tokens", "users", "departments", "organizations" RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('a brand-new org starts uninitialized, at setup step 1', async () => {
    const res = await request(app.getHttpServer())
      .get('/organizations/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const body = res.body as OrgSettingsBody;
    expect(body.isInitialized).toBe(false);
    expect(body.setupStep).toBe(1);
    expect(body.canEdit).toBe(true);
  });

  it('HR and EMPLOYEE get 403 on the full settings read (ADMIN only)', async () => {
    await request(app.getHttpServer())
      .get('/organizations/settings')
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/organizations/settings')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(403);
  });

  it('public branding is readable by any authenticated role and leaks nothing else', async () => {
    const res = await request(app.getHttpServer())
      .get('/organizations/settings/public')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect(res.body).toEqual({
      isInitialized: false,
      // Seeded at registration from organizationName (see AuthService.register)
      // so the Setup Wizard's Company Profile step doesn't ask the founder to
      // retype it — still fully editable, just no longer blank on day one.
      companyName: 'Org Settings E2E Org',
      tagline: null,
      companyLogoUrl: null,
      // companyLogoKey and the currency/date/time/tax-declaration prefs
      // below were added to getPublicBranding() so non-ADMIN callers (e.g.
      // Payroll Templates, Offboarding) can read them without full
      // /organizations/settings access — see organization-settings.service.ts.
      companyLogoKey: null,
      faviconUrl: null,
      primaryColor: '#0646b8',
      secondaryColor: '#14161d',
      enableWFH: true,
      currencySymbol: '₹',
      defaultNoticeDays: 30,
      dateFormat: 'DD-MM-YYYY',
      timeFormat: '24',
      enableTaxDeclaration: true,
      autoCarryForwardEnabled: false,
      // Org-wide leave/attendance switches exposed to every role so the apps can hide what is turned off.
      allowCarryForward: true,
      allowLeaveEncashment: true,
      // Negative balance is off unless switched on (see org-leave-switches.ts); the mode says what happens when it is.
      allowNegativeLeaveBalance: false,
      negativeLeaveBalanceMode: 'MARK_AS_LOP',
      requireSelfieForPunch: true,
      // What a check-in/out needs by default, and the WFH days allowed per month (unset = no limit).
      locationMode: 'ENFORCED',
      wfhDaysPerMonth: null,
      // Needed client-side wherever a user enters a wall-clock time that
      // must be converted to UTC before being sent to an endpoint that
      // stores/interprets timestamps as UTC (e.g. attendance Excel import)
      // — see getPublicBranding()'s own comment on this field.
      timezone: 'Asia/Kolkata',
      allowNoEmail: true,
      attendanceMethod: 'BOTH',
      bodyFont: 'Roboto',
      headingFont: 'Merriweather',
      incomeTaxEnabled: true,
      leaveEncashmentBasis: 'BASIC',
      loginMethod: 'EMAIL_OR_ID',
    });
  });

  it('EMPLOYEE gets 403 updating a section', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/profile')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ companyName: 'Nope Inc' })
      .expect(403);
  });

  it('rejects an unknown section', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/not-a-real-section')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ x: 1 })
      .expect(400);
  });

  it('updates the profile section and advances setupStep, ignoring non-whitelisted fields', async () => {
    const res = await request(app.getHttpServer())
      .patch('/organizations/settings/profile')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        companyName: 'Acme Corp',
        legalName: 'Acme Corporation Pvt Ltd',
        // Required for complete-setup below (REQUIRED_FOR_COMPLETION).
        companyLogoUrl: 'org-id/branding/logo.png',
        // Not in the `profile` section whitelist — must be silently ignored.
        gstin: '29ABCDE1234F1Z5',
        setupStep: 2,
      })
      .expect(200);
    const body = res.body as OrgSettingsBody;
    expect(body.companyName).toBe('Acme Corp');
    expect(body.legalName).toBe('Acme Corporation Pvt Ltd');
    expect(body.gstin).toBeNull();
    expect(body.setupStep).toBe(2);
  });

  it('rejects a malformed GSTIN in the registration section', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/registration')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ gstin: 'not-a-real-gstin' })
      .expect(400);
  });

  it('branding section: watermarkLogo round-trips and defaults to false', async () => {
    const initial = await request(app.getHttpServer())
      .get('/organizations/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect((initial.body as OrgSettingsBody).watermarkLogo).toBe(false);

    const enabled = await request(app.getHttpServer())
      .patch('/organizations/settings/branding')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ watermarkLogo: true })
      .expect(200);
    expect((enabled.body as OrgSettingsBody).watermarkLogo).toBe(true);

    const disabled = await request(app.getHttpServer())
      .patch('/organizations/settings/branding')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ watermarkLogo: false })
      .expect(200);
    expect((disabled.body as OrgSettingsBody).watermarkLogo).toBe(false);
  });

  it('accepts a valid registration section', async () => {
    const res = await request(app.getHttpServer())
      .patch('/organizations/settings/registration')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ gstin: '29ABCDE1234F1Z5', pan: 'ABCDE1234F' })
      .expect(200);
    const body = res.body as OrgSettingsBody;
    expect(body.gstin).toBe('29ABCDE1234F1Z5');
    expect(body.pan).toBe('ABCDE1234F');
  });

  it('General Settings saves the regularization caps; blank clears them to null', async () => {
    const patch = (body: object) =>
      request(app.getHttpServer())
        .patch('/organizations/settings/policies')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(body);
    const set = await patch({ regularizationMonthlyLimit: 4, regularizationResubmitLimit: 2 });
    expect(set.status).toBe(200);
    expect(set.body.regularizationMonthlyLimit).toBe(4);
    expect(set.body.regularizationResubmitLimit).toBe(2);
    const cleared = await patch({ regularizationMonthlyLimit: '', regularizationResubmitLimit: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.regularizationMonthlyLimit).toBeNull();
    expect(cleared.body.regularizationResubmitLimit).toBeNull();
  });

  it('deriving attendancePayrollPrefs: policies section write updates the narrower field AttendanceService actually reads', async () => {
    // The standalone 'attendancePayroll' section was folded into the
    // combined 'policies' section/tab — see SECTION_FIELDS's comment above
    // the 'policies' entry in organization-settings.service.ts.
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        orgPayrollAttendancePrefs: {
          defaultShiftStartTime: '10:00',
          defaultShiftEndTime: '19:00',
          defaultLateInThresholdMinutes: 20,
          defaultEarlyOutThresholdMinutes: 20,
          defaultMinHoursForPresent: 7,
          defaultMinHoursForHalfDay: 3.5,
          weekendDays: [0],
        },
      })
      .expect(200);

    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    expect(org.attendancePayrollPrefs).toEqual({
      defaultShiftStartTime: '10:00',
      defaultShiftEndTime: '19:00',
      defaultLateInThresholdMinutes: 20,
      defaultEarlyOutThresholdMinutes: 20,
      defaultMinHoursForPresent: 7,
      defaultMinHoursForHalfDay: 3.5,
      weekendDays: [0],
    });
  });

  it('a department created afterward inherits the org defaults, not the schema hardcoded ones', async () => {
    // Department's shift/threshold columns carry Prisma @default()s
    // (09:30/18:30/15/15/8/4) that are never actually "unset" once a row
    // exists — DepartmentsService.create() must explicitly seed them from
    // Organization.attendancePayrollPrefs (just set above) rather than
    // letting those hardcoded defaults silently apply.
    const res = await request(app.getHttpServer())
      .post('/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Org Defaults Dept', code: 'ODD' })
      .expect(201);
    const body = res.body as {
      shiftStartTime: string;
      shiftEndTime: string;
      lateInThresholdMinutes: number;
      earlyOutThresholdMinutes: number;
      minHoursForPresent: number;
      minHoursForHalfDay: number;
    };
    // The shift comes from the department's (compulsory) work schedule; the limits come from the company settings.
    expect(body.shiftStartTime).toBe('09:30');
    expect(body.shiftEndTime).toBe('18:30');
    expect(body.lateInThresholdMinutes).toBe(20);
    expect(body.earlyOutThresholdMinutes).toBe(20);
    expect(body.minHoursForPresent).toBe(7);
    expect(body.minHoursForHalfDay).toBe(3.5);
  });

  it('a partial policies write (missing all 7 shift keys) merges against the existing prefs instead of wiping attendancePayrollPrefs', async () => {
    // Deliberately omits defaultShiftStartTime/etc. entirely — only a
    // frontend that always sends the full blob would mask the bug this
    // guards against.
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        orgPayrollAttendancePrefs: { notifySalaryRevision: false },
      })
      .expect(200);

    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    expect(org.attendancePayrollPrefs).toEqual({
      defaultShiftStartTime: '10:00',
      defaultShiftEndTime: '19:00',
      defaultLateInThresholdMinutes: 20,
      defaultEarlyOutThresholdMinutes: 20,
      defaultMinHoursForPresent: 7,
      defaultMinHoursForHalfDay: 3.5,
      weekendDays: [0],
    });
  });

  it('org attendance defaults flow to departments still on the old value, not to customised ones, and are editable per department', async () => {
    const mk = async (name: string, code: string) =>
      (
        (
          await request(app.getHttpServer())
            .post('/departments')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name, code })
            .expect(201)
        ).body as { id: string }
      ).id;
    const inheritId = await mk('Inherit Dept', 'INH');
    const customId = await mk('Custom Dept', 'CUS');
    await request(app.getHttpServer())
      .patch(`/departments/${customId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ lateInThresholdMinutes: 5, breakMinutes: 45 })
      .expect(200);

    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        orgPayrollAttendancePrefs: {
          defaultLateInThresholdMinutes: 25,
          defaultMinHoursForPresent: 7.5,
          defaultBreakMinutes: 30,
        },
      })
      .expect(200);

    const defaults = await request(app.getHttpServer())
      .get('/departments/attendance-defaults')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(defaults.body).toMatchObject({
      lateInThresholdMinutes: 25,
      minHoursForPresent: 7.5,
      breakMinutes: 30,
    });

    const list = await request(app.getHttpServer())
      .get('/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    type Row = {
      id: string;
      lateInThresholdMinutes: number;
      minHoursForPresent: number;
      breakMinutes: number;
    };
    const rows = (list.body as { data: Row[] }).data;
    const inherit = rows.find((d) => d.id === inheritId)!;
    const custom = rows.find((d) => d.id === customId)!;
    expect(inherit.lateInThresholdMinutes).toBe(25);
    expect(inherit.minHoursForPresent).toBe(7.5);
    expect(inherit.breakMinutes).toBe(30);
    // Customised values survive; the untouched field still follows the org.
    expect(custom.lateInThresholdMinutes).toBe(5);
    expect(custom.breakMinutes).toBe(45);
    expect(custom.minHoursForPresent).toBe(7.5);

    // Put the org back so later tests see the defaults they expect.
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        orgPayrollAttendancePrefs: {
          defaultLateInThresholdMinutes: 20,
          defaultMinHoursForPresent: 7,
          defaultBreakMinutes: 1,
        },
      })
      .expect(200);
  });
  it('a partial policies write keeps orgPayrollAttendancePrefs itself merged (not just the derived copy)', async () => {
    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    const prefs = org.orgPayrollAttendancePrefs as Record<string, unknown>;
    expect(prefs.notifySalaryRevision).toBe(false);
    expect(prefs.defaultShiftStartTime).toBe('10:00');
    expect(prefs.weekendDays).toEqual([0]);
    // Keys never sent in any request survive from the column default.
    expect(prefs.defaultWorkWeek).toBe('custom');
  });

  it('a partial policies PATCH preserves sibling keys in the policies JSON', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ policies: { financialYearStartMonth: 1 } })
      .expect(200);
    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    const policies = org.policies as Record<string, unknown>;
    expect(policies.financialYearStartMonth).toBe(1);
    expect(policies.currencySymbol).toBe('₹');
    expect(policies.dateFormat).toBe('DD-MM-YYYY');
    expect(policies.timezone).toBe('Asia/Kolkata');
  });

  it('a partial documentNumbering PATCH deep-merges, keeping other types and the counter', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/documentNumbering')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ documentNumbering: { employeeId: { format: 'AC-{00000}' } } })
      .expect(200);
    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    const numbering = org.documentNumbering as Record<
      string,
      Record<string, unknown>
    >;
    expect(numbering.employeeId.format).toBe('AC-{00000}');
    expect(numbering.employeeId.resetRule).toBe('never');
    expect(typeof numbering.employeeId.counter).toBe('number');
    expect(numbering.payslip.format).toBe('PS-{DD_MM_YYYY}-{00001}');
  });

  it.each([0, 13, 99, 4.5, 'abc'])(
    'rejects financialYearStartMonth=%p with 400',
    async (month) => {
      await request(app.getHttpServer())
        .patch('/organizations/settings/policies')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ policies: { financialYearStartMonth: month } })
        .expect(400);
    },
  );

  it('writing policies.timezone keeps Organization.timezone in sync; only India time is accepted', async () => {
    // The product is India-only, so any other timezone is rejected and nothing is written.
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ policies: { timezone: 'Asia/Dubai' } })
      .expect(400);
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ policies: { timezone: 'Asia/Kolkata' } })
      .expect(200);
    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    expect(org.timezone).toBe('Asia/Kolkata');
    expect((org.policies as Record<string, unknown>).timezone).toBe(
      'Asia/Kolkata',
    );
  });

  it.each([
    ['profile', { companyName: 12345 }],
    ['profile', { companyLogoUrl: { a: 1 } }],
    ['documentNumbering', { documentNumbering: 'DP-{0000}' }],
    ['documentNumbering', { documentNumbering: { employeeId: 'x' } }],
    ['policies', { policies: 'nope' }],
    ['policies', { policies: [1, 2] }],
    ['policies', { policies: { defaultNoticeDays: -1 } }],
    [
      'policies',
      { orgPayrollAttendancePrefs: { defaultMinHoursForPresent: 25 } },
    ],
    [
      'policies',
      { orgPayrollAttendancePrefs: { defaultMinHoursForPresent: -1 } },
    ],
    [
      'policies',
      { orgPayrollAttendancePrefs: { defaultShiftStartTime: '99:99' } },
    ],
    ['policies', { orgPayrollAttendancePrefs: { weekendDays: [7] } }],
    ['branding', { primaryColor: 'red' }],
    ['branding', { secondaryColor: null }],
    ['branding', { watermarkLogo: 'yes' }],
    ['contact', { country: null }],
    ['signatory', { signatories: 'Jane' }],
    ['profile', { setupStep: -1 }],
    ['profile', { setupStep: 99 }],
  ])(
    'rejects a wrong-type/out-of-range %s write with 400 (not 500): %j',
    async (section, body) => {
      await request(app.getHttpServer())
        .patch(`/organizations/settings/${section}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send(body)
        .expect(400);
    },
  );

  it('rejects a malformed IFSC in the banking section', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/banking')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ banking: { ifscCode: 'bad' } })
      .expect(400);
  });

  it('accepts the contact section, satisfying the fields required for complete-setup', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/contact')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        registeredAddress: '123 Main St',
        // Required for complete-setup below (REQUIRED_FOR_COMPLETION).
        corporateAddress: '123 Main St',
        website: 'https://acme.test',
        city: 'Mumbai',
        state: 'Maharashtra',
        country: 'India',
        pincode: '400001',
        phone: '+91 98765 43210',
        contactEmail: 'hr@acme.test',
      })
      .expect(200);
  });

  it('replaces the full signatories array on the signatory section', async () => {
    const res = await request(app.getHttpServer())
      .patch('/organizations/settings/signatory')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        signatories: [
          {
            id: '1',
            name: 'Jane Founder',
            designation: 'CEO',
            isPrimary: true,
          },
        ],
      })
      .expect(200);
    const body = res.body as OrgSettingsBody;
    expect(body.signatories).toHaveLength(1);
  });

  it('replaces custom employee categories via the employeeTypes section', async () => {
    const res = await request(app.getHttpServer())
      .patch('/organizations/settings/employeeTypes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        customEmployeeTypes: [{ value: 'gig_worker', label: 'Gig Worker' }],
      })
      .expect(200);
    expect((res.body as OrgSettingsBody).customEmployeeTypes).toEqual([
      { value: 'gig_worker', label: 'Gig Worker' },
    ]);
  });

  it('previews the next document number without consuming the counter', async () => {
    const first = await request(app.getHttpServer())
      .get('/organizations/settings/document-numbering/payslip/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const second = await request(app.getHttpServer())
      .get('/organizations/settings/document-numbering/payslip/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const firstBody = first.body as PreviewBody;
    const secondBody = second.body as PreviewBody;
    expect(firstBody.preview).toBe(secondBody.preview);
    // Default format is "PS-{DD_MM_YYYY}-{00001}" (see the Organization.
    // documentNumbering default in prisma/schema.prisma) — an underscored
    // date, not a bare 6-digit YYMMDD, and 5-digit counter padding.
    expect(firstBody.preview).toMatch(/^PS-\d{2}_\d{2}_\d{4}-00001$/);
  });

  it('404s previewing an unknown document type', async () => {
    await request(app.getHttpServer())
      .get('/organizations/settings/document-numbering/not-a-type/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
  });

  it('complete-setup fails while required fields are still missing', async () => {
    // Reset just the one remaining required field this test needs to be
    // missing (mobile isn't required, but we can null out `phone` to
    // re-trigger the failure path deterministically).
    await prisma.organization.update({
      where: { id: organizationId },
      data: { phone: null },
    });
    const res = await request(app.getHttpServer())
      .post('/organizations/settings/complete-setup')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
    expect((res.body as ErrorBody).message).toMatch(/phone/);
  });

  it('complete-setup also requires the policies / document-numbering keys the wizard requires', async () => {
    const before = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    const policies = before.policies as Record<string, unknown>;
    await prisma.organization.update({
      where: { id: organizationId },
      data: {
        phone: '+91 98765 43210',
        policies: { ...policies, financialYearStartMonth: null },
      },
    });
    const res = await request(app.getHttpServer())
      .post('/organizations/settings/complete-setup')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
    expect((res.body as ErrorBody).message).toMatch(
      /policies\.financialYearStartMonth/,
    );
    await prisma.organization.update({
      where: { id: organizationId },
      data: { phone: null, policies: before.policies as object },
    });
  });

  it('complete-setup succeeds once all required fields are present, and sets isInitialized', async () => {
    await request(app.getHttpServer())
      .patch('/organizations/settings/contact')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ phone: '+91 98765 43210' })
      .expect(200);

    const res = await request(app.getHttpServer())
      .post('/organizations/settings/complete-setup')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    const body = res.body as OrgSettingsBody;
    expect(body.isInitialized).toBe(true);
    expect(body.initializedAt).not.toBeNull();
    // finishing setup moves the saved wizard position to the last step (it used to stay where the last save left it)
    expect(body.setupStep).toBe(7);

    const publicView = await request(app.getHttpServer())
      .get('/organizations/settings/public')
      .set('Authorization', `Bearer ${employeeToken}`)
      .expect(200);
    expect((publicView.body as OrgSettingsBody).isInitialized).toBe(true);
  });

  it('reset-setup flips isInitialized back to false without clearing data', async () => {
    const res = await request(app.getHttpServer())
      .post('/organizations/settings/reset-setup')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    const body = res.body as OrgSettingsBody;
    expect(body.isInitialized).toBe(false);
    expect(body.companyName).toBe('Acme Corp');
  });

  // Last on purpose: it rewrites the org's default shift, which the tests above depend on.
  it('default shift: break is mandatory, working hours are computed and consistency is enforced', async () => {
    const send = (prefs: Record<string, unknown>) =>
      request(app.getHttpServer())
        .patch('/organizations/settings/policies')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          orgPayrollAttendancePrefs: {
            defaultShiftStartTime: '09:30',
            defaultShiftEndTime: '18:30',
            defaultMinHoursForPresent: 8,
            defaultMinHoursForHalfDay: 4,
            ...prefs,
          },
        });
    // With a company default schedule chosen, break timing is edited on Work Schedules, so it is cleared for this check.
    const own = await prisma.organization.findFirstOrThrow({ where: { id: organizationId } });
    await prisma.organization.update({ where: { id: organizationId }, data: { attendancePayrollPrefs: { ...(own.attendancePayrollPrefs as object), defaultScheduleId: null } } });
    // Blank break rejected; an explicit 0 is accepted.
    await send({ defaultBreakMinutes: '' }).expect(400);
    // Present hours above the net working time (9h - 90min = 7.5h) rejected.
    await send({ defaultBreakMinutes: 90 }).expect(400);
    // Break as long as the shift rejected.
    await send({ defaultBreakMinutes: 540 }).expect(400);
    // Valid: working hours per day are computed, whatever was typed.
    await send({
      defaultBreakMinutes: 60,
      defaultWorkingHoursPerDay: 5,
    }).expect(200);
    const org = await prisma.organization.findFirstOrThrow({
      where: { id: organizationId },
    });
    const prefs = org.orgPayrollAttendancePrefs as Record<string, unknown>;
    expect(prefs.defaultWorkWeek).toBe('custom');
    expect(prefs.defaultBreakMinutes).toBe(60);
    // The unpaid break cannot be 0: it is taken off the worked time (and off weekend / holiday overtime).
    await send({ defaultBreakMinutes: 0, defaultMinHoursForPresent: 8 }).expect(
      400,
    );
    await send({ defaultBreakMinutes: 1, defaultMinHoursForPresent: 8 }).expect(
      200,
    );
  });

  it('hides and refuses comp-off while the company has it switched off', async () => {
    const set = (enableCompOff: boolean) =>
      request(app.getHttpServer())
        .patch('/organizations/settings/policies')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ enableCompOff })
        .expect(200);
    const get = (url: string) => request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${adminToken}`);
    const hasCompOffType = async () => JSON.stringify((await get('/leave-types').expect(200)).body).includes('"COMPOFF"');

    expect(await hasCompOffType()).toBe(true);
    // A waiting claim blocks switching off.
    const founder = await prisma.user.findFirstOrThrow({ where: { organizationId } });
    const claim = await prisma.compOff.create({
      data: { organizationId, employeeId: founder.id, earnedForDate: '2026-01-04', reason: 'Waiting claim', daysEarned: 1 },
    });
    await request(app.getHttpServer())
      .patch('/organizations/settings/policies')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enableCompOff: false })
      .expect(400);
    await prisma.compOff.delete({ where: { id: claim.id } });
    await set(false);
    expect((await get('/modules').expect(200)).body.disabled).toContain('module.feature_comp_off');
    await get('/comp-offs').expect(403);
    expect(await hasCompOffType()).toBe(false);
    await set(true);
    await get('/comp-offs').expect(200);
    expect(await hasCompOffType()).toBe(true);
  });
});
