import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as path from 'path';
import PDFDocument from 'pdfkit';
import * as QRCode from 'qrcode';
import { backendPublicUrl } from '../common/backend-url';
import { signPayslipToken } from './payslip-verify-token';
import { PayrollRunStatus, PayrollTemplate, Prisma } from '@prisma/client';
import type { TaxDetails } from './tax-engine';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { BrandingLookupService } from '../company-brands/branding-lookup.service';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import {
  DEFAULT_TIMEZONE,
  formatDateDisplay,
  formatDateTimeDisplay,
  type TimeFormatPattern,
} from './format-date';
import { lastDayOfMonth } from './payroll-date-math';
import { amountInWords } from './number-to-words';
import { compareEmployees } from '../common/employee-order';
import {
  BULK_PAYSLIP_CONCURRENCY,
  BULK_PAYSLIP_MAX,
  bulkPayslipFilename,
  mapInBatches,
  mergePdfBuffers,
} from './bulk-payslips';
import { readStoredFile } from '../files/file-storage.config';
import { attachWatermark } from '../common/pdf-watermark';
import { decryptPersonalData } from '../common/personal-data-crypto';
import { FONTS_DIR, ROBOTO_FILES } from '../common/fonts-dir';
import { formatHours } from '../common/format-hours';
import { resolvePdfTheme } from './pdf-theme';

/**
 * Pure port of the original release's payslipPdfController module — THE universal
 * payslip layout, every employee/every run renders through this same
 * template. Nothing here is per-tenant/per-employee custom; only the
 * *data* fed in varies (a component with no line in earnings/deductions
 * simply never appears, since the payroll engine never generated a line
 * for it) and the *branding/toggles* come from the active PayrollTemplate.
 *
 * PAN/UAN/Bank Details rows read from personalData (see the showPAN/
 * showUAN/showBankDetails branches below). PF Number/ESIC Number still
 * always render '-' — no such field is collected anywhere in the app yet.
 * PayrollTemplate itself needs no "Organization fallback" (unlike the old
 * system) — its company* fields already carry real DB-level defaults
 * (Batch 5b), so the old applyOrganizationFallback() has no equivalent
 * here.
 */

const MONTHS = [
  '',
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const PAGE_W = 595.28; // A4 portrait, points
const PAGE_H = 841.89;
const MARGIN = 32;
const CONTENT_W = PAGE_W - MARGIN * 2;

const INK_900 = '#14161d';
const INK_600 = '#4c5262';
const INK_400 = '#98a1b3';
const BORDER = '#e5e7eb';
const EARN_GREEN = '#23584e';
const DEDUCT_RED = '#b33e36';

const FONT_MAP: Record<
  string,
  { regular: string; bold: string; oblique: string }
> = {
  HELVETICA: {
    regular: 'Helvetica',
    bold: 'Helvetica-Bold',
    oblique: 'Helvetica-Oblique',
  },
  TIMES_ROMAN: {
    regular: 'Times-Roman',
    bold: 'Times-Bold',
    oblique: 'Times-Italic',
  },
  COURIER: {
    regular: 'Courier',
    bold: 'Courier-Bold',
    oblique: 'Courier-Oblique',
  },
  // Not among PDFKit's 14 built-in standard fonts — embedded from bundled
  // .woff files (assets/fonts/) and registered on each doc instance below,
  // under these same names, before any doc.font() call can reference them.
  ROBOTO: {
    regular: 'Roboto',
    bold: 'Roboto-Bold',
    oblique: 'Roboto-Italic',
  },
  MERRIWEATHER: {
    regular: 'Merriweather',
    bold: 'Merriweather-Bold',
    oblique: 'Merriweather-Italic',
  },
  ROBOTO_MONO: {
    regular: 'RobotoMono',
    bold: 'RobotoMono-Bold',
    oblique: 'RobotoMono-Italic',
  },
};

// Registers every bundled custom font onto one PDFDocument instance, under
// the exact names FONT_MAP's ROBOTO/MERRIWEATHER/ROBOTO_MONO entries
// reference — cheap (a handful of small .woff files), so registered
// unconditionally rather than only for the template's chosen family.
function registerCustomFonts(doc: PDFKit.PDFDocument): void {
  const files: Record<string, string> = {
    Roboto: ROBOTO_FILES.regular,
    'Roboto-Bold': ROBOTO_FILES.bold,
    'Roboto-Italic': ROBOTO_FILES.italic,
    Merriweather: 'Merriweather-Regular.woff',
    'Merriweather-Bold': 'Merriweather-Bold.woff',
    'Merriweather-Italic': 'Merriweather-Italic.woff',
    RobotoMono: 'RobotoMono-Regular.woff',
    'RobotoMono-Bold': 'RobotoMono-Bold.woff',
    'RobotoMono-Italic': 'RobotoMono-Italic.woff',
  };
  for (const [name, file] of Object.entries(files)) {
    doc.registerFont(name, path.join(FONTS_DIR, file));
  }
}

// Currency symbols the bundled Roboto can draw (plain ASCII symbols work in every font).
const ROBOTO_CURRENCY_SYMBOLS = new Set(['₹', '€', '£', '¥']);
// eslint-disable-next-line no-control-regex -- ASCII-only check, not a stray control char
const ASCII_ONLY = /^[\x00-\x7F]+$/;
const isPrintableCurrencySymbol = (symbol: string) =>
  ASCII_ONLY.test(symbol) || ROBOTO_CURRENCY_SYMBOLS.has(symbol);

// True when `value` contains a symbol that only Roboto can draw and the current font is not already Roboto.
const needsRupeeFont = (value: string, currentFont: string) =>
  /[₹€£¥]/.test(value) && !currentFont.startsWith('Roboto');

// A header colour the template chose itself; the saved blue / purple defaults count as not chosen (the header then follows the primary).
const chosenHeader = (hex: string | null | undefined) =>
  /^#[0-9a-fA-F]{6}$/.test(hex || '') &&
  !['#0646b8', '#5546e0'].includes((hex as string).toLowerCase())
    ? (hex as string)
    : null;

interface PayrollLine {
  code: string;
  name: string;
  amount: number;
  taxable?: boolean;
  // Variable pay scaled by company performance: how the amount was worked
  // out, printed in small type under the line.
  note?: string;
}

interface YtdTotals {
  grossSalary: number;
  totalDeductions: number;
  netPay: number;
  earningsByCode: Record<string, number>;
  deductionsByCode: Record<string, number>;
}

// Shape the renderer actually reads off a run — satisfied by both a real
// (Prisma-fetched) PayrollRun+employee and the dummy preview run below.
interface PayslipRun {
  id: string;
  // Present on real runs (a full row); the dummy preview has none, and its QR simply will not verify.
  organizationId?: string;
  payslipNumber: string | null;
  month: number;
  year: number;
  paidAt: Date | null;
  // Snapshot taken at calculation (nullable — absent on older runs and the dummy preview).
  designation?: string | null;
  departmentName?: string | null;
  gradeLevel?: string | null;
  // Supplementary (off-cycle) run: 1, 2, ... and its label; 0 / absent for the regular run.
  runSequence?: number;
  runLabel?: string | null;
  netPay: number;
  netPayInWords: string;
  grossSalary: number;
  totalDeductions: number;
  attendanceSummary: unknown;
  earnings: unknown;
  deductions: unknown;
  employerContributions: unknown;
  // Income-tax working saved at calculation (absent on older runs and the dummy preview).
  taxDetails?: unknown;
  employee: {
    employeeId: string;
    name: string;
    designation: string | null;
    joiningDate: Date | string | null;
    department: { name: string } | null;
    personalData?: unknown;
  };
}

// Same fixed, illustrative figures as the original release's buildDummyPayroll —
// exercises every section of the layout (earnings, deductions, employer
// contributions, YTD is intentionally skipped since there's no real
// financial year to aggregate) without reading any real employee data.
function buildDummyRun(): PayslipRun {
  const now = new Date();
  return {
    id: 'preview',
    payslipNumber: 'PS-PREVIEW',
    month: now.getMonth() + 1,
    year: now.getFullYear(),
    paidAt: now,
    attendanceSummary: {
      workingDays: 26,
      presentDays: 24,
      weekendWorkDays: 4,
      holidayWorkDays: 1,
      paidLeaveDays: 1,
      lopDays: 1,
      halfDays: 0,
      overtimeHours: 6,
      payableDays: 25,
      totalDaysInMonth: 31,
    },
    earnings: [
      { code: 'BASIC', name: 'Basic Salary', amount: 35000, taxable: true },
      {
        code: 'HRA',
        name: 'House Rent Allowance',
        amount: 14000,
        taxable: true,
      },
      {
        code: 'SPECIAL',
        name: 'Fixed Allowance',
        amount: 8500,
        taxable: true,
      },
      {
        code: 'CONVEYANCE',
        name: 'Conveyance Allowance',
        amount: 1600,
        taxable: false,
      },
    ],
    deductions: [
      { code: 'PF', name: 'Provident Fund', amount: 4200 },
      { code: 'ESI', name: 'ESI', amount: 435 },
      { code: 'PT', name: 'Professional Tax', amount: 200 },
      { code: 'INCOME_TAX', name: 'Income Tax (TDS)', amount: 2100 },
    ],
    employerContributions: [
      { code: 'PF_ER', name: 'Employer PF', amount: 4200 },
      { code: 'ESI_ER', name: 'Employer ESI', amount: 1885 },
    ],
    grossSalary: 59100,
    totalDeductions: 6935,
    netPay: 52165,
    netPayInWords: 'Rupees Fifty Two Thousand One Hundred Sixty Five Only',
    employee: {
      employeeId: 'DP-0000',
      name: 'Demo',
      designation: 'Senior Software Engineer',
      department: null,
      joiningDate: '2022-06-15',
    },
  };
}

// What the payslip prints from the organisation record besides the template: the registration line and watermark,
// and the Time Format / timezone of the "Generated on" line.
interface PrintInfo {
  watermark: boolean;
  registrationLine: string;
  timeFormat: TimeFormatPattern;
  timeZone: string;
  // The organization's own brand colours (General Settings > Branding), used when the payslip template has none of its own.
  brandPrimary?: string | null;
  brandSecondary?: string | null;
}

@Injectable()
export class PayslipPdfService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly payrollSettingsService: PayrollSettingsService,
    private readonly brandingLookup: BrandingLookupService,
  ) {}

  // Payslips issued before their look was saved keep today's: done once after start-up, before anyone edits a template.
  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void (async () => {
      const orgs = await this.scopedPrisma.organization.findMany({ select: { id: true } });
      for (const o of orgs) await this.freezeIssuedPayslips(o.id);
    })().catch(() => {}), 5000).unref();
  }

  // Saves the current look on every locked / paid payslip that has none yet.
  async freezeIssuedPayslips(organizationId: string): Promise<void> {
    const where = {
      organizationId,
      status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
      payslipSnapshot: { equals: Prisma.DbNull },
    };
    const runs = await this.scopedPrisma.payrollRun.findMany({ where, select: { brandId: true } });
    for (const brandId of new Set(runs.map((r) => r.brandId))) {
      const look = await this.currentLook(organizationId, brandId);
      await this.scopedPrisma.payrollRun.updateMany({ where: { ...where, brandId }, data: { payslipSnapshot: look as unknown as Prisma.InputJsonValue } });
    }
  }

  // The preview's made-up payslip, using the components this company has set up (sample amounts: the component's own
  // default or percentage, else a round figure). With none set up, the stock example.
  private async sampleRunFromComponents(organizationId: string): Promise<PayslipRun> {
    const dummy = buildDummyRun();
    const components = await this.scopedPrisma.salaryComponent.findMany({
      where: { organizationId, isActive: true, showOnPayslip: true },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    });
    if (!components?.length) return dummy;
    const basic = 35000;
    const line = (c: (typeof components)[number]) => ({
      code: c.code,
      name: c.name,
      amount: c.code === 'BASIC' ? basic
        : c.defaultValue > 0 ? c.defaultValue
        : c.percentageValue ? Math.round((basic * c.percentageValue) / 100)
        : 1000,
      taxable: c.isTaxable,
    });
    const earnings = components.filter((c) => c.type === 'EARNING' && !c.isEmployerContribution).map(line);
    const deductions = components.filter((c) => c.type === 'DEDUCTION' && !c.isEmployerContribution).map(line);
    const employerContributions = components.filter((c) => c.isEmployerContribution).map(line);
    const total = (lines: { amount: number }[]) => lines.reduce((sum, l) => sum + l.amount, 0);
    const grossSalary = total(earnings);
    const totalDeductions = total(deductions);
    const netPay = grossSalary - totalDeductions;
    return { ...dummy, organizationId, earnings, deductions, employerContributions, grossSalary, totalDeductions, netPay, netPayInWords: amountInWords(Math.max(netPay, 0)) };
  }

  // What a payslip of this company looks like now: its own template (else the parent's), company details and extra lines.
  private async currentLook(organizationId: string, brandId: string | null | undefined) {
    const [template, printInfo] = await Promise.all([
      this.getActiveTemplate(organizationId, brandId),
      this.getOrgPrintInfo(organizationId, brandId),
    ]);
    return this.withExtraLines(await this.withBrand(template, brandId, organizationId), printInfo);
  }

  private withExtraLines(template: PayrollTemplate, printInfo: PrintInfo) {
    const lines = (Array.isArray(template.extraLines) ? template.extraLines : []) as { label: string; value: string; place?: string }[];
    const joined = (place: string) => lines.filter((l) => (l.place ?? 'header') === place).map((l) => `${l.label}: ${l.value}`).join('   |   ');
    const header = joined('header');
    const footer = joined('footer');
    return {
      template: footer ? { ...template, footerText: [template.footerText, footer].filter(Boolean).join('   |   ') } : template,
      printInfo: header ? { ...printInfo, registrationLine: [printInfo.registrationLine, header].filter(Boolean).join('   |   ') } : printInfo,
    };
  }

  // A sister company's payslip: its name, logo and address replace the template's header values. A run with no brand keeps the
  // template exactly as it is, so a company with no sister companies gets the payslip it always did.
  private async withBrand<
    T extends {
      companyName: string;
      companyAddress: string | null;
      companyEmail: string | null;
      companyWebsite: string | null;
      companyContactNumber: string | null;
      companyLogoUrl: string | null;
    },
  >(
    template: T,
    brandId: string | null | undefined,
    organizationId: string,
  ): Promise<T> {
    if (!brandId) return template;
    const b = await this.brandingLookup.forBrand(organizationId, brandId);
    if (!b.brandId) return template;
    return {
      ...template,
      companyName: b.companyName,
      companyAddress: b.address ?? template.companyAddress,
      companyEmail: b.contactEmail ?? template.companyEmail,
      companyWebsite: b.website ?? template.companyWebsite,
      companyContactNumber: b.phone ?? template.companyContactNumber,
      companyLogoUrl: b.logoUrl ?? template.companyLogoUrl,
    };
  }

  // Every finalized payslip of a month as ONE PDF, in employee-ID order, each starting on a new page. Each payslip is drawn by
  // buildPayslipPdfBuffer (so it is identical to the single download) and the results are joined. Only regular monthly runs;
  // a run that is not finalized yet is left out and counted in `skipped`.
  async buildBulkPayslipsPdf(
    month: number,
    year: number,
    organizationId: string,
  ): Promise<{
    buffer: Buffer;
    filename: string;
    count: number;
    skipped: number;
  }> {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        month,
        year,
        isFinalSettlement: false,
        runSequence: 0,
      },
      select: {
        id: true,
        status: true,
        employee: { select: { employeeId: true, name: true, companyRank: true } },
      },
    });
    const finalStatuses: PayrollRunStatus[] = [
      PayrollRunStatus.APPROVED,
      PayrollRunStatus.LOCKED,
      PayrollRunStatus.PAID,
    ];
    const ready = runs
      .filter((r) => finalStatuses.includes(r.status))
      .sort(
        (a, b) => compareEmployees(a.employee, b.employee),
      );
    if (ready.length === 0) {
      throw new BadRequestException(
        'There are no finalized payslips for this month yet.',
      );
    }
    if (ready.length > BULK_PAYSLIP_MAX) {
      throw new BadRequestException(
        `This month has ${ready.length} payslips, more than the ${BULK_PAYSLIP_MAX} that can be downloaded at once. Download them by department instead.`,
      );
    }
    const pdfs = await mapInBatches(
      ready,
      BULK_PAYSLIP_CONCURRENCY,
      async (r) =>
        (await this.buildPayslipPdfBuffer(r.id, organizationId)).buffer,
    );
    return {
      buffer: await mergePdfBuffers(pdfs),
      filename: bulkPayslipFilename(month, year),
      count: ready.length,
      skipped: runs.length - ready.length,
    };
  }

  async buildPayslipPdfBuffer(
    runId: string,
    organizationId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const run = await this.scopedPrisma.payrollRun.findFirst({
      where: { id: runId, organizationId },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            employeeId: true,
            designation: true,
            joiningDate: true,
            department: { select: { name: true } },
            personalData: true,
          },
        },
      },
    });
    if (!run) throw new NotFoundException('Payslip not found.');

    const issued = run.status === PayrollRunStatus.LOCKED || run.status === PayrollRunStatus.PAID;
    const saved = issued ? (run.payslipSnapshot as unknown as { template: PayrollTemplate; printInfo: PrintInfo } | null) : null;
    const [look, settings, ytd] = await Promise.all([
      saved ?? this.currentLook(organizationId, run.brandId),
      this.payrollSettingsService.getOrCreate(organizationId),
      run.financialYear
        ? this.computeYtdTotals(
            run.employeeId,
            run.financialYear,
            run.month,
            run.year,
            organizationId,
          )
        : Promise.resolve(null),
    ]);
    if (issued && !saved) {
      await this.scopedPrisma.payrollRun.updateMany({ where: { id: run.id, organizationId }, data: { payslipSnapshot: look as unknown as Prisma.InputJsonValue } });
    }

    return this.renderPayslipPdf(run, look.template, settings, ytd, look.printInfo);
  }

  // The payslip as it was when this revision of the run was finalised (the run itself now holds the corrected figures).
  // Built from the revision's saved figures; branding, template and settings are the current ones.
  async buildRevisionPayslipPdfBuffer(
    runId: string,
    revision: number,
    organizationId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const [run, saved] = await Promise.all([
      this.scopedPrisma.payrollRun.findFirst({
        where: { id: runId, organizationId },
        include: {
          employee: {
            select: {
              id: true,
              name: true,
              employeeId: true,
              designation: true,
              joiningDate: true,
              department: { select: { name: true } },
              personalData: true,
            },
          },
        },
      }),
      this.scopedPrisma.payrollRunRevision.findFirst({
        where: { organizationId, payrollRunId: runId, revision },
      }),
    ]);
    if (!run || !saved) throw new NotFoundException('Payslip not found.');
    const snapshot = saved.snapshot as Record<string, unknown>;
    const asFinalised = { ...run, ...snapshot } as typeof run;
    const [look, settings, ytd] = await Promise.all([
      this.currentLook(organizationId, run.brandId),
      this.payrollSettingsService.getOrCreate(organizationId),
      run.financialYear
        ? this.computeYtdTotals(
            run.employeeId,
            run.financialYear,
            run.month,
            run.year,
            organizationId,
          )
        : Promise.resolve(null),
    ]);
    const rendered = await this.renderPayslipPdf(asFinalised, look.template, settings, ytd, look.printInfo);
    return {
      buffer: rendered.buffer,
      filename: rendered.filename.replace(/\.pdf$/, `-rev${revision}.pdf`),
    };
  }

  // Organization Settings > Branding > "Watermark this logo on generated
  // documents" — a behavior switch, not a branding value, so it's read
  // from Organization even though PayrollTemplate's own company* fields
  // deliberately never fall back there (see this file's header comment).
  // The watermark image itself still comes from the template's own
  // companyLogoUrl (renderPayslipPdf's existing logoBuffer) so a payslip's
  // watermark always matches whatever logo its own header already shows.
  private async getOrgPrintInfo(
    organizationId: string,
    brandId?: string | null,
  ): Promise<PrintInfo> {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: {
        watermarkLogo: true,
        gstin: true,
        cin: true,
        pan: true,
        tan: true,
        registrationNumber: true,
        lin: true,
        msmeRegistrationNumber: true,
        labourLicenseNumber: true,
        timezone: true,
        policies: true,
        primaryColor: true,
        secondaryColor: true,
      },
    });
    // Organization Settings > Registration Details, printed under the header contact line when filled in. A sister company's
    // payslip prints that company's own details (nothing from the parent where it has none).
    const reg = brandId
      ? await this.brandingLookup.forBrand(organizationId, brandId)
      : null;
    const r = reg?.brandId ? reg.registration : org;
    const registrationLine = [
      ['GSTIN', r?.gstin],
      ['CIN', r?.cin],
      ['Reg. No', r?.registrationNumber],
      ['PAN', r?.pan],
      ['TAN', r?.tan],
      ['LIN', r?.lin],
      ['MSME', r?.msmeRegistrationNumber],
      ['Labour Lic.', r?.labourLicenseNumber],
    ]
      .filter(([, v]) => typeof v === 'string' && v.trim())
      .map(([k, v]) => `${k}: ${(v as string).trim()}`)
      .join('   |   ');
    const timeFormat = (org?.policies as { timeFormat?: unknown } | null)
      ?.timeFormat;
    return {
      watermark: org?.watermarkLogo ?? false,
      registrationLine,
      // The organisation's General Settings: the "Generated on" line is in its Time Format and timezone.
      timeFormat: timeFormat === '24' ? '24' : '12',
      timeZone: org?.timezone || DEFAULT_TIMEZONE,
      brandPrimary: org?.primaryColor ?? null,
      brandSecondary: org?.secondaryColor ?? null,
    };
  }

  // Renders a dummy, fixed-figure payslip through the exact same layout
  // code as a real one — used by the template editor's "Preview" button so
  // HR can see branding/toggle changes without a real PayrollRun. No real
  // employee data is read; `templateOverride` is the in-progress (possibly
  // unsaved) editor state posted straight from the frontend, so every
  // PayrollTemplate column must already be present in it.
  async buildPreviewPdfBuffer(
    templateOverride: PayrollTemplate,
    organizationId: string,
  ): Promise<Buffer> {
    const [settings, printInfo] = await Promise.all([
      this.payrollSettingsService.getOrCreate(organizationId),
      this.getOrgPrintInfo(organizationId, templateOverride.brandId),
    ]);
    const sample = await this.sampleRunFromComponents(organizationId);
    const look = this.withExtraLines(await this.withBrand(templateOverride, templateOverride.brandId, organizationId), printInfo);
    const { buffer } = await this.renderPayslipPdf(
      sample,
      look.template,
      settings,
      null,
      look.printInfo,
    );
    return buffer;
  }

  private async renderPayslipPdf(
    run: PayslipRun,
    template: PayrollTemplate,
    settings: Awaited<ReturnType<PayrollSettingsService['getOrCreate']>>,
    ytd: YtdTotals | null,
    printInfo: PrintInfo,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const rawSymbol = settings.currencySymbol || '₹';
    // pdfkit's standard 14 fonts only cover WinAnsi, which has no ₹ — it printed as a stray glyph (a "1" in jsPDF's
    // equivalent), so the payslip used to fall back to "Rs." for any non-ASCII symbol. The bundled full Roboto has ₹
    // (and € £ ¥), so those symbols are now printed as themselves: any amount containing one is drawn in Roboto by
    // text() below while everything else keeps the template's font. Other symbols still fall back to "Rs.".
    const currencySymbol = isPrintableCurrencySymbol(rawSymbol)
      ? rawSymbol
      : 'Rs.';
    const money = (n: number | null | undefined) =>
      `${currencySymbol}${currencySymbol === 'Rs.' ? ' ' : ''}${Number(n || 0).toLocaleString('en-IN')}`;

    // The company's own colour when it has chosen one (template first, then its brand); otherwise the app's teal.
    const theme = resolvePdfTheme(
      [template.primaryColor, printInfo.brandPrimary],
      [template.secondaryColor, printInfo.brandSecondary],
    );
    const primary = theme.primary;
    const secondary = theme.secondary;
    const headerColor =
      chosenHeader(template.headerColor) ?? primary;
    const fonts = FONT_MAP[template.fontFamily] ?? FONT_MAP.HELVETICA;

    // companyLogoUrl is a durable relativeKey (see payroll-templates.service.ts's
    // withSignedLogo — signing only ever happens at the API-response
    // boundary, never here), so it's read straight off disk/S3 rather than
    // fetched over HTTP. PNG/JPEG only — pdfkit's image embedding doesn't
    // support SVG, and a logo uploaded as SVG (branding uploads accept any
    // image/* mime) just silently skips embedding rather than erroring the
    // whole payslip render.
    const logoBuffer = template.companyLogoUrl
      ? await readStoredFile(template.companyLogoUrl).catch(() => null)
      : null;

    // Prefer the snapshot taken at calculation; older runs (no snapshot) fall back to the live values.
    const deptName = run.departmentName || run.employee.department?.name || '-';
    const designation = run.designation || run.employee.designation || '-';
    // Lines that came to nothing this month (Overtime Pay 0, ESI 0...) are left off the printed payslip; the totals
    // still include them. A payslip with only such lines keeps them so the tables are not empty.
    const nonZero = (lines: PayrollLine[]) => {
      const kept = lines.filter((l) => Number(l.amount) !== 0);
      return kept.length > 0 ? kept : lines;
    };
    const earnings = nonZero(run.earnings as PayrollLine[]);
    const deductions = nonZero(run.deductions as PayrollLine[]);
    // Employer lines switched off for the CTC (EDLI and the PF admin charge by default) are not printed on the payslip.
    const notInCtc = new Set(
      run.organizationId
        ? (
            await this.scopedPrisma.salaryComponent.findMany({
              where: { organizationId: run.organizationId, isEmployerContribution: true, includeInCTC: false },
              select: { code: true },
            })
          ).map((c) => c.code)
        : [],
    );
    const employerContributions = (run.employerContributions as PayrollLine[]).filter((c) => !notInCtc.has(c.code));

    const rowCount = Math.max(earnings.length, deductions.length, 1);
    const tableRowH = rowCount > 10 ? 11 : rowCount > 6 ? 13 : 15;
    const tableFontSize = rowCount > 10 ? 6.5 : 7.5;

    // The QR opens the public verification page (GET /verify/payslip/:token): a signed link, not the figures themselves.
    let qrLink: string | null = null;
    try {
      qrLink = `${backendPublicUrl()}/verify/payslip/${signPayslipToken(run.organizationId ?? '', run.id)}`;
    } catch {
      /* no signing secret configured: the payslip is still produced, just without the QR */
    }
    const qrBuffer =
      template.showQRCode && qrLink
        ? await QRCode.toBuffer(qrLink, {
            type: 'png',
            margin: 0,
            width: 200,
            color: { dark: secondary, light: '#FFFFFFFF' },
          }).catch(() => null)
        : null;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        margin: MARGIN,
        size: 'A4',
        bufferPages: true,
      });
      registerCustomFonts(doc);
      if (printInfo.watermark) attachWatermark(doc, logoBuffer);
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Remembers the font the template last selected, so a ₹ amount can borrow Roboto for one call and hand the
      // template font back. (PDFKit does not expose the name a font was registered under.)
      let currentFont: string = fonts.regular;
      /* eslint-disable @typescript-eslint/unbound-method, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unnecessary-type-assertion --
         PDFKit's font() is overloaded, which its typings can't express through call()/bind(); this wrapper only
         records the name passed in and forwards every argument untouched. */
      type FontFn = (
        src: string | Buffer,
        family?: string | number,
        size?: number,
      ) => PDFKit.PDFDocument;
      const originalFont = doc.font as unknown as FontFn;
      const selectFont = (src: string): PDFKit.PDFDocument =>
        originalFont.call(doc, src);
      doc.font = ((
        src: string | Buffer,
        family?: string | number,
        size?: number,
      ): PDFKit.PDFDocument => {
        if (typeof src === 'string') currentFont = src;
        return originalFont.call(doc, src, family, size);
      }) as unknown as typeof doc.font;
      /* eslint-enable @typescript-eslint/unbound-method, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unnecessary-type-assertion */

      const text = (
        str: string | number | null | undefined,
        x: number,
        y: number,
        opts: PDFKit.Mixins.TextOptions = {},
      ) => {
        const value = String(str ?? '');
        // Standard fonts and the other bundled families have no ₹ glyph; Roboto does.
        if (!needsRupeeFont(value, currentFont)) {
          return doc.text(value, x, y, { lineBreak: false, ...opts });
        }
        const keep = currentFont;
        selectFont(
          /bold/i.test(keep)
            ? 'Roboto-Bold'
            : /italic|oblique/i.test(keep)
              ? 'Roboto-Italic'
              : 'Roboto',
        );
        doc.text(value, x, y, { lineBreak: false, ...opts });
        selectFont(keep);
        return doc;
      };

      if (template.watermarkText) {
        doc.save();
        doc.rotate(-38, { origin: [PAGE_W / 2, PAGE_H / 2] });
        doc
          .font(fonts.bold)
          .fontSize(60)
          .fillColor('#000000')
          .fillOpacity(0.045)
          .text(template.watermarkText, 0, PAGE_H / 2 - 30, {
            width: PAGE_W,
            align: 'center',
            lineBreak: true,
          });
        doc.restore();
        doc.fillOpacity(1);
      }

      // ── Header band ──────────────────────────────────────────────────
      // Height is measured from the actual content, not hardcoded — a
      // fixed 78px band clipped (or worse, silently overflowed white-on-
      // white past its own dark background) for any org whose address or
      // "email | phone | website" line was long enough to wrap to 2-3
      // lines, which is a real address, not an edge case.
      const logoSize = 44;
      const textX = logoBuffer ? MARGIN + logoSize + 12 : MARGIN;
      const infoWidth = 280 - (textX - MARGIN);
      const contactBits = [
        template.companyEmail,
        template.companyContactNumber,
        template.companyWebsite,
      ]
        .filter(Boolean)
        .join('   |   ');

      const nameH = doc
        .font(fonts.bold)
        .fontSize(15)
        .heightOfString(template.companyName, { width: infoWidth });
      const addressH =
        template.showCompanyAddress && template.companyAddress
          ? doc
              .font(fonts.regular)
              .fontSize(7.5)
              .heightOfString(template.companyAddress, {
                width: infoWidth,
                lineBreak: true,
              }) + 4
          : 0;
      const contactH = contactBits
        ? doc
            .font(fonts.regular)
            .fontSize(7.5)
            .heightOfString(contactBits, { width: infoWidth, lineBreak: true })
        : 0;
      const regLine = printInfo.registrationLine;
      const regH = regLine
        ? doc
            .font(fonts.regular)
            .fontSize(7)
            .heightOfString(regLine, { width: infoWidth, lineBreak: true }) + 3
        : 0;
      const leftColH = 15 + nameH + addressH + contactH + regH;
      const rightColH = 16 + 22 + 16 + (run.payslipNumber ? 12 : 0) + 10;
      const headerH = Math.max(78, leftColH + 17, rightColH);

      doc.rect(0, 0, PAGE_W, headerH).fill(headerColor);
      if (logoBuffer) {
        try {
          doc.image(logoBuffer, MARGIN, 17, {
            fit: [logoSize, logoSize],
            align: 'center',
            valign: 'center',
          });
        } catch {
          // Unsupported image format (e.g. a logo uploaded as SVG) — skip
          // embedding rather than fail the whole payslip render.
        }
      }
      doc.font(fonts.bold).fontSize(15).fillColor('#FFFFFF');
      text(template.companyName, textX, 15, { width: infoWidth });
      let infoY = 15 + nameH + 4;
      if (template.showCompanyAddress && template.companyAddress) {
        doc.font(fonts.regular).fontSize(7.5).fillColor('#FFFFFF');
        text(template.companyAddress, textX, infoY, {
          width: infoWidth,
          lineBreak: true,
        });
        infoY = doc.y + 4;
      }
      if (contactBits) {
        doc.font(fonts.regular).fontSize(7.5).fillColor('#FFFFFF');
        text(contactBits, textX, infoY, { width: infoWidth, lineBreak: true });
        infoY = doc.y + 3;
      }
      if (regLine) {
        doc.font(fonts.regular).fontSize(7).fillColor('#FFFFFF');
        text(regLine, textX, infoY, { width: infoWidth, lineBreak: true });
      }

      doc.font(fonts.bold).fontSize(18).fillColor('#FFFFFF');
      text(
        (run.runSequence ?? 0) > 0 ? 'SUPPLEMENTARY PAYSLIP' : 'PAYSLIP',
        PAGE_W - MARGIN - 220,
        16,
        {
          width: 220,
          align: 'right',
        },
      );
      const periodLabel = `${MONTHS[run.month]} ${run.year}${run.runLabel ? ` - ${run.runLabel}` : ''}`;
      doc.font(fonts.regular).fontSize(8.5).fillColor('#FFFFFF');
      text(periodLabel, PAGE_W - MARGIN - 220, 38, {
        width: 220,
        align: 'right',
      });
      const payDate = run.paidAt ? formatDateDisplay(run.paidAt) : 'Pending';
      const periodStart = formatDateDisplay(
        `${run.year}-${String(run.month).padStart(2, '0')}-01`,
      );
      const periodEnd = formatDateDisplay(lastDayOfMonth(run.month, run.year));
      doc.fontSize(7.5);
      text(
        `Pay Period: ${periodStart} to ${periodEnd}  |  Pay Date: ${payDate}`,
        PAGE_W - MARGIN - 220,
        54,
        { width: 220, align: 'right' },
      );
      if (run.payslipNumber) {
        doc.fontSize(7);
        text(`Payslip No: ${run.payslipNumber}`, PAGE_W - MARGIN - 220, 66, {
          width: 220,
          align: 'right',
        });
      }

      // ── Three cards: Employee Details / Attendance Summary / Net Pay ──
      let y = headerH + 20;
      const cardH = 158;
      const gap = 10;
      const empW = Math.round(CONTENT_W * 0.48);
      const attW = Math.round(CONTENT_W * 0.27);
      const netW = CONTENT_W - empW - attW - gap * 2;
      const empX = MARGIN;
      const attX = empX + empW + gap;
      const netX = attX + attW + gap;

      doc.roundedRect(empX, y, empW, cardH, 8).fillAndStroke('#ffffff', BORDER);
      doc.font(fonts.bold).fontSize(8.5).fillColor(primary);
      text('EMPLOYEE DETAILS', empX + 10, y + 9);
      const empFields: [string, string][] = [
        ['Employee ID', run.employee.employeeId || '-'],
        ['Name', run.employee.name || '-'],
        ['Department', deptName],
        ['Designation', designation],
        [
          'Date of Joining',
          run.employee.joiningDate
            ? formatDateDisplay(run.employee.joiningDate)
            : '-',
        ],
      ];
      const td = run.taxDetails as TaxDetails | null | undefined;
      if (td && typeof td === 'object' && td.financialYear) {
        empFields.push(['Financial Year', td.financialYear]);
        empFields.push([
          'Tax Regime',
          td.regime === 'OLD' ? 'Old regime' : 'New regime',
        ]);
      }
      // PF Number/ESIC Number still have no data source anywhere in the
      // app (no such field is collected) — those two rows stay '-' until
      // one exists. PAN/UAN/Bank read from personalData below.
      // Identifiers are encrypted at rest and a nested include hands back the ciphertext, so decrypt before printing.
      const pd = decryptPersonalData(run.employee.personalData) as Record<
        string,
        unknown
      > | null;
      const pdStr = (key: string) => {
        const v = pd?.[key];
        return typeof v === 'string' ? v.trim() : '';
      };
      if (template.showPAN) empFields.push(['PAN', pdStr('panNumber') || '-']);
      if (template.showUAN) empFields.push(['UAN', pdStr('uanNumber') || '-']);
      if (template.showPFNumber)
        empFields.push(['PF Number', pdStr('pfNumber') || '-']);
      if (template.showESIC)
        empFields.push(['ESIC Number', pdStr('esicNumber') || '-']);
      if (template.showBankDetails) {
        empFields.push(['Bank Name', pdStr('bankName') || '-']);
        empFields.push(['Bank Account', pdStr('bankAccountNo') || '-']);
        empFields.push(['IFSC Code', pdStr('bankIFSC') || '-']);
      }
      this.drawTwoColKV(
        doc,
        text,
        empFields,
        empX + 10,
        y + 24,
        empW - 20,
        fonts,
      );

      doc.roundedRect(attX, y, attW, cardH, 8).fillAndStroke('#ffffff', BORDER);
      doc.font(fonts.bold).fontSize(8.5).fillColor(primary);
      text('ATTENDANCE SUMMARY', attX + 10, y + 9, { width: attW - 20 });
      const a = (run.attendanceSummary ?? {}) as Record<
        string,
        number | undefined
      >;
      // Weekly Offs and Holidays are the days actually paid as such (attendance rows plus the calendar's weekly offs and
      // holidays, see payroll/off-days.ts). Older runs saved before those counts existed show the figures they have.
      // A half-day attendance row is paid as a full day, so LOP is only the days lost to Absent / unmarked days.
      const lopFullDays = a.lopDays ?? null;
      const attFields: [string, string | number][] = [
        ['Working Days', a.workingDays ?? '-'],
        // Paid leave is paid like a worked day, so it is counted with the present days.
        ['Present Days (incl. paid leave)', a.presentDays == null ? '-' : Math.round((Number(a.workedDays ?? a.presentDays) + Number(a.paidLeaveDays ?? 0)) * 100) / 100],
        ['Half Days', a.halfDays ?? '-'],
        ['Weekly Offs', a.weeklyOffs ?? '-'],
        ['Holidays', a.holidays ?? '-'],
        ['Unpaid Leave', a.unpaidLeaveDays ?? '-'],
        ['LOP Days', lopFullDays ?? '-'],
        // Last month's days paid in advance (payroll run before the month ended) and then not worked, deducted now.
        ...(a.priorMonthLopDays ? [['LOP from last month', a.priorMonthLopDays] as [string, number]] : []),
        ['OT Hours', a.overtimeHours == null ? '-' : formatHours(a.overtimeHours)],
        [
          'Payable Days',
          a.payableDays != null
            ? `${a.payableDays}/${a.totalDaysInMonth ?? '-'}`
            : '-',
        ],
      ];
      this.drawOneColKV(
        doc,
        text,
        attFields,
        attX + 10,
        y + 24,
        attW - 20,
        fonts,
      );
      // The Payable Days figure is out of the whole month, because that is what each earning is divided by.
      if (a.payableDays != null && a.totalDaysInMonth) {
        doc.font(fonts.oblique).fontSize(6.3).fillColor(INK_600);
        text(
          `Each earning = amount ÷ ${a.totalDaysInMonth} × ${a.payableDays} payable days.`,
          attX,
          y + cardH + 5,
          { width: attW },
        );
      }

      // A light card in the brand colour rather than a heavy dark block: the figure is what matters.
      doc
        .roundedRect(netX, y, netW, cardH, 8)
        .fillAndStroke(theme.soft, theme.softBorder);
      doc.font(fonts.regular).fontSize(8).fillColor(INK_600);
      text('NET PAY', netX + 10, y + 12);
      doc.font(fonts.bold).fontSize(19).fillColor(secondary);
      text(money(run.netPay), netX + 10, y + 26, { width: netW - 20 });
      doc.font(fonts.oblique).fontSize(6.6).fillColor(INK_600);
      text(run.netPayInWords || '', netX + 10, y + 54, {
        width: netW - 20,
        lineBreak: true,
      });

      y += cardH + 20;

      // ── Earnings / Deductions ────────────────────────────────────────
      const colW = (CONTENT_W - gap) / 2;
      const leftX = MARGIN;
      const rightX = MARGIN + colW + gap;
      const amtColW = 62;
      const ytdColW = template.showYTD ? 52 : 0;
      const nameColW = colW - amtColW - ytdColW - 8;

      const earnEndY = this.drawLedgerTable(doc, text, {
        title: 'EARNINGS',
        x: leftX,
        y,
        width: colW,
        rows: earnings,
        color: EARN_GREEN,
        totalLabel: 'Gross Earnings',
        totalValue: run.grossSalary,
        ytdMap: ytd?.earningsByCode,
        ytdTotal: ytd?.grossSalary,
        showYtd: template.showYTD,
        nameColW,
        amtColW,
        ytdColW,
        rowH: tableRowH,
        fontSize: tableFontSize,
        fonts,
        money,
      });
      const dedEndY = this.drawLedgerTable(doc, text, {
        title: 'DEDUCTIONS',
        x: rightX,
        y,
        width: colW,
        rows: deductions,
        color: DEDUCT_RED,
        totalLabel: 'Total Deductions',
        totalValue: run.totalDeductions,
        ytdMap: ytd?.deductionsByCode,
        ytdTotal: ytd?.totalDeductions,
        showYtd: template.showYTD,
        nameColW,
        amtColW,
        ytdColW,
        rowH: tableRowH,
        fontSize: tableFontSize,
        fonts,
        money,
      });
      // The days not paid are already taken out of the earnings; say where the reduction came from, below the deductions
      // (not part of Total Deductions).
      const cut = (run.attendanceSummary ?? {}) as Record<
        string,
        number | undefined
      >;
      let noteEndY = dedEndY;
      const cutLines: string[] = [];
      if ((cut.lwpPayCut ?? 0) > 0)
        cutLines.push(
          `Leave without pay (LWP) - ${cut.unpaidLeaveDays ?? 0} day(s): - ${money(cut.lwpPayCut)}`,
        );
      if ((cut.lopPayCut ?? 0) > 0)
        cutLines.push(
          `Absent / unmarked (LOP) - ${cut.lopDays ?? 0} day(s): - ${money(cut.lopPayCut)}`,
        );
      if (cutLines.length > 0) {
        doc.font(fonts.bold).fontSize(6.8).fillColor('#6b7280');
        text('Pay already reduced in the earnings:', rightX, noteEndY + 6, {
          width: colW,
        });
        doc.font(fonts.regular).fontSize(6.8).fillColor('#6b7280');
        cutLines.forEach((line, i) =>
          text(line, rightX, noteEndY + 16 + i * 9, { width: colW }),
        );
        noteEndY += 16 + cutLines.length * 9;
      }
      y = Math.max(earnEndY, noteEndY) + 18;

      // ── Net Payable highlighted band ──────────────────────────────────
      const bandH = 42;
      doc.roundedRect(MARGIN, y, CONTENT_W, bandH, 6).fill(primary);
      doc.font(fonts.bold).fontSize(11).fillColor('#FFFFFF');
      text('NET PAYABLE', MARGIN + 14, y + 8);
      doc.font(fonts.regular).fontSize(6.8).fillColor('#e8e7fb');
      text('Gross Earnings - Total Deductions', MARGIN + 14, y + 22);
      doc.font(fonts.bold).fontSize(16).fillColor('#FFFFFF');
      text(money(run.netPay), MARGIN, y + 9, {
        width: CONTENT_W - 14,
        align: 'right',
      });
      y += bandH + 18;

      // ── Employer contributions ─────────────────────────────────────────
      // Lines the template hides (per component code) are left off, and the CTC below sums only what is printed.
      const hiddenEr = new Set(template.hiddenEmployerContributionCodes ?? []);
      const erShown = employerContributions.filter(
        (c) => !hiddenEr.has(c.code),
      );
      if (template.showEmployerContributions && erShown.length > 0) {
        doc.font(fonts.bold).fontSize(9).fillColor(INK_900);
        text('EMPLOYER CONTRIBUTIONS', MARGIN, y);
        y += 14;
        // Every contribution is listed, four to a row — only the first four used to print while the CTC total
        // below summed them all, so the printed lines did not add up to the printed total.
        const ecColW = Math.min(140, CONTENT_W / 4);
        for (let rowStart = 0; rowStart < erShown.length; rowStart += 4) {
          erShown.slice(rowStart, rowStart + 4).forEach((c, i) => {
            doc.font(fonts.regular).fontSize(7.2).fillColor(INK_600);
            text(c.name, MARGIN + i * ecColW, y, { width: ecColW - 8 });
            doc.font(fonts.bold).fontSize(9).fillColor(INK_900);
            text(money(c.amount), MARGIN + i * ecColW, y + 10, {
              width: ecColW - 8,
            });
          });
          y += 26;
        }
        doc.font(fonts.oblique).fontSize(6.6).fillColor(INK_400);
        text(
          'Employer Contributions are not deducted from employee salary.',
          MARGIN,
          y,
        );
        y += 14;

        if (template.showCTC) {
          const totalCTC =
            (run.grossSalary || 0) +
            erShown.reduce((sum, c) => sum + (c.amount || 0), 0);
          doc.font(fonts.bold).fontSize(7.5).fillColor(INK_900);
          text('Total CTC (this period)', MARGIN, y);
          text(money(totalCTC), MARGIN, y, {
            width: CONTENT_W - 14,
            align: 'right',
          });
          y += 16;
        }
      }

      // ── Year to Date ────────────────────────────────────────────────────
      if (template.showYTD && ytd) {
        doc.font(fonts.bold).fontSize(9).fillColor(INK_900);
        text('YEAR TO DATE', MARGIN, y);
        y += 14;
        const ytdStats: [string, string][] = [
          ['Gross Earnings YTD', money(ytd.grossSalary)],
          ['Total Deductions YTD', money(ytd.totalDeductions)],
          ['Net Pay YTD', money(ytd.netPay)],
        ];
        const statW = CONTENT_W / 3;
        ytdStats.forEach(([label, val], i) => {
          doc.font(fonts.regular).fontSize(7).fillColor(INK_400);
          text(label, MARGIN + i * statW, y, { width: statW - 10 });
          doc.font(fonts.bold).fontSize(10).fillColor(INK_900);
          text(val, MARGIN + i * statW, y + 10, { width: statW - 10 });
        });
        y += 30;
      }

      // ── Income tax projection ───────────────────────────────────────────
      // How this month's TDS was arrived at: the year's projected income, what is deducted from it, the tax on the
      // slabs and what is still to be withheld. Skipped for runs with no saved tax working (older runs, no income tax).
      if (td && typeof td === 'object' && td.financialYear) {
        const taxRows: [string, string, boolean?][] = [
          ['Projected gross income for the year', money(td.grossAnnualIncome)],
        ];
        const exempt = (td.exemptions?.hra || 0) + (td.exemptions?.lta || 0);
        if (exempt > 0)
          taxRows.push(['Less: exemptions (HRA / LTA)', `- ${money(exempt)}`]);
        const deductionTotal = Object.values(td.deductions || {}).reduce(
          (sum, v) => sum + (Number(v) || 0),
          0,
        );
        if (deductionTotal > 0)
          taxRows.push([
            'Less: standard / other deductions',
            `- ${money(deductionTotal)}`,
          ]);
        taxRows.push(['Taxable income', money(td.taxableIncome), true]);
        taxRows.push(['Tax on slabs', money(td.taxBeforeCess)]);
        if (td.rebate > 0)
          taxRows.push(['Less: rebate u/s 87A', `- ${money(td.rebate)}`]);
        if (td.surcharge > 0) taxRows.push(['Surcharge', money(td.surcharge)]);
        taxRows.push(['Health & education cess', money(td.cess)]);
        if (td.relief89 > 0)
          taxRows.push(['Less: relief u/s 89', `- ${money(td.relief89)}`]);
        taxRows.push([
          'Total tax for the year (rounded to Rs. 10)',
          money(td.totalAnnualTax),
          true,
        ]);
        const deductedTillNow = (td.ytdTDS || 0) + (td.monthlyTDS || 0);
        if (td.previousEmployerTDS > 0)
          taxRows.push([
            'TDS deducted by previous employer',
            money(td.previousEmployerTDS),
          ]);
        taxRows.push(['TDS deducted till this month', money(deductedTillNow)]);
        taxRows.push([
          'Balance tax to be deducted',
          money(
            Math.max(
              0,
              td.totalAnnualTax -
                (td.previousEmployerTDS || 0) -
                deductedTillNow,
            ),
          ),
        ]);
        const rowPitch = 11.5;
        const blockH = 18 + taxRows.length * rowPitch;
        if (y + blockH > PAGE_H - 100) {
          doc.addPage();
          y = MARGIN;
        }
        doc.font(fonts.bold).fontSize(9).fillColor(INK_900);
        text(
          `INCOME TAX PROJECTION FOR FY ${td.financialYear} (${td.regime === 'OLD' ? 'OLD' : 'NEW'} REGIME)`,
          MARGIN,
          y,
        );
        y += 15;
        const tableW = Math.min(300, CONTENT_W);
        taxRows.forEach(([label, value, strong]) => {
          doc
            .font(strong ? fonts.bold : fonts.regular)
            .fontSize(7.4)
            .fillColor(strong ? INK_900 : INK_600);
          text(label, MARGIN, y, { width: tableW - 90 });
          text(value, MARGIN + tableW - 90, y, { width: 90, align: 'right' });
          y += rowPitch;
        });
        y += 8;
      }

      // ── Footer ──────────────────────────────────────────────────────────
      if (template.showFooter) {
        const footerY = Math.min(y + 4, PAGE_H - 96);
        doc
          .moveTo(MARGIN, footerY)
          .lineTo(PAGE_W - MARGIN, footerY)
          .strokeColor(BORDER)
          .stroke();
        let fy = footerY + 8;
        doc.font(fonts.oblique).fontSize(7).fillColor(INK_600);
        text(`Amount in Words: ${run.netPayInWords || '-'}`, MARGIN, fy, {
          width: CONTENT_W - 74,
          lineBreak: true,
        });
        fy = Math.max(doc.y + 3, fy + 10);
        doc.font(fonts.regular).fontSize(6.5).fillColor(INK_400);
        text(
          `Generated on ${formatDateTimeDisplay(new Date(), '', 'DD-MM-YYYY', printInfo.timeFormat, printInfo.timeZone)}`,
          MARGIN,
          fy,
          { width: CONTENT_W - 74 },
        );
        fy += 9;
        text(
          `Generated by: ${template.companyName} HRMS  |  Digitally Verified`,
          MARGIN,
          fy,
          {
            width: CONTENT_W - 74,
          },
        );
        fy += 9;
        if (template.signatoryName && template.showSignatory !== false) {
          text(
            `Authorized Signatory: ${template.signatoryName}${template.signatoryDesignation ? ` (${template.signatoryDesignation})` : ''}`,
            MARGIN,
            fy,
            { width: CONTENT_W - 74 },
          );
          fy += 9;
        }
        doc.font(fonts.oblique).fontSize(6.3).fillColor(INK_400);
        text(
          'This is a computer-generated payslip and does not require a physical signature.',
          MARGIN,
          fy,
          { width: CONTENT_W - 74, lineBreak: true },
        );
        fy = doc.y + 2;
        if (template.footerText) {
          text(template.footerText, MARGIN, fy, {
            width: CONTENT_W - 74,
            lineBreak: true,
          });
        }

        if (qrBuffer) {
          try {
            doc.image(qrBuffer, PAGE_W - MARGIN - 56, footerY + 6, {
              fit: [56, 56],
            });
          } catch {
            /* malformed buffer, skip */
          }
        }
      }

      doc.end();
    });

    return {
      buffer,
      // Employee code first so a downloaded file says whose it is: DP-0006-August.pdf.
      filename: `${run.employee.employeeId}-${MONTHS[run.month]}.pdf`,
    };
  }

  private async getActiveTemplate(organizationId: string, brandId?: string | null) {
    if (brandId) {
      const own = await this.scopedPrisma.payrollTemplate.findFirst({ where: { organizationId, brandId } });
      if (own) return own;
    }
    let template = await this.scopedPrisma.payrollTemplate.findFirst({
      where: { organizationId, isDefault: true },
    });
    if (!template) {
      template = await this.scopedPrisma.payrollTemplate.findFirst({
        where: { organizationId, brandId: null },
        orderBy: { createdAt: 'asc' },
      });
    }
    if (!template) {
      // The first template starts from the organization's own company details instead of the "Your Company Name"
      // placeholder, so a payslip never goes out under a made-up name.
      const org = await this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: {
          companyName: true,
          registeredAddress: true,
          contactEmail: true,
          website: true,
          phone: true,
          companyLogoUrl: true,
        },
      });
      template = await this.scopedPrisma.payrollTemplate.create({
        data: {
          organizationId,
          name: 'Default Template',
          isDefault: true,
          ...(org?.companyName?.trim() && {
            companyName: org.companyName.trim(),
          }),
          companyAddress: org?.registeredAddress || null,
          companyEmail: org?.contactEmail || null,
          companyWebsite: org?.website || null,
          companyContactNumber: org?.phone || null,
          companyLogoUrl: org?.companyLogoUrl || null,
        },
      });
    }
    return template;
  }

  // Reads already-persisted, already-calculated PayrollRun rows for this
  // employee's financial year up to (and including) the current run, and
  // sums them — a read-time aggregation only. It does not recompute or
  // alter anything the payroll engine produced.
  private async computeYtdTotals(
    employeeId: string,
    financialYear: string,
    currentMonth: number,
    currentYear: number,
    organizationId: string,
  ): Promise<YtdTotals | null> {
    const currentIdx = currentYear * 12 + currentMonth;
    const rows = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        financialYear,
        isFinalSettlement: false,
        status: {
          in: [
            PayrollRunStatus.APPROVED,
            PayrollRunStatus.LOCKED,
            PayrollRunStatus.PAID,
          ],
        },
      },
      select: {
        month: true,
        year: true,
        grossSalary: true,
        totalDeductions: true,
        netPay: true,
        earnings: true,
        deductions: true,
      },
    });

    const relevant = rows.filter((r) => r.year * 12 + r.month <= currentIdx);
    if (relevant.length === 0) return null;

    const totals: YtdTotals = {
      grossSalary: 0,
      totalDeductions: 0,
      netPay: 0,
      earningsByCode: {},
      deductionsByCode: {},
    };
    for (const r of relevant) {
      totals.grossSalary += Number(r.grossSalary) || 0;
      totals.totalDeductions += Number(r.totalDeductions) || 0;
      totals.netPay += Number(r.netPay) || 0;
      const earningLines = r.earnings as unknown as PayrollLine[];
      const deductionLines = r.deductions as unknown as PayrollLine[];
      for (const e of earningLines) {
        totals.earningsByCode[e.code] =
          (totals.earningsByCode[e.code] || 0) + (Number(e.amount) || 0);
      }
      for (const d of deductionLines) {
        totals.deductionsByCode[d.code] =
          (totals.deductionsByCode[d.code] || 0) + (Number(d.amount) || 0);
      }
    }
    return totals;
  }

  // Fixed-height, two-per-row label/value grid (Employee Details card).
  private drawTwoColKV(
    doc: PDFKit.PDFDocument,
    text: (
      str: string | number | null | undefined,
      x: number,
      y: number,
      opts?: PDFKit.Mixins.TextOptions,
    ) => unknown,
    pairs: [string, string][],
    x: number,
    y: number,
    w: number,
    fonts: { regular: string; bold: string },
  ) {
    const colW = w / 2;
    // Label (6.3pt) + value (7.3pt) stacked within each row: an 8pt offset
    // between them and a 20pt row pitch (was 7/15) leaves real air both
    // between the label and its value and between one row and the next —
    // at 15 the value's descenders butted straight into the next label.
    const rowH = 20;
    let cy = y;
    const draw = ([label, value]: [string, string], px: number) => {
      doc.font(fonts.bold).fontSize(6.3).fillColor(INK_400);
      text(String(label).toUpperCase(), px, cy, { width: colW - 6 });
      doc.font(fonts.regular).fontSize(7.3).fillColor(INK_900);
      text(this.fitText(doc, value, colW - 6), px, cy + 8, { width: colW - 6 });
    };
    for (let i = 0; i < pairs.length; i += 2) {
      draw(pairs[i], x);
      if (pairs[i + 1]) draw(pairs[i + 1], x + colW);
      cy += rowH;
    }
  }

  // Fixed-height, single-column label/value list (Attendance Summary card).
  private drawOneColKV(
    doc: PDFKit.PDFDocument,
    text: (
      str: string | number | null | undefined,
      x: number,
      y: number,
      opts?: PDFKit.Mixins.TextOptions,
    ) => unknown,
    pairs: [string, string | number][],
    x: number,
    y: number,
    w: number,
    fonts: { regular: string; bold: string },
  ) {
    const rowH = 12;
    let cy = y;
    for (const [label, value] of pairs) {
      doc.font(fonts.regular).fontSize(7).fillColor(INK_600);
      text(label, x, cy, { width: w * 0.6 });
      doc.font(fonts.bold).fontSize(7).fillColor(INK_900);
      text(value, x + w * 0.58, cy, { width: w * 0.42, align: 'right' });
      cy += rowH;
    }
  }

  // Earnings/Deductions ledger — Component / Amount / (optional) YTD
  // columns, dynamic row count, plus a bold total row. Returns the y
  // position just below the table so the caller can align the taller of
  // the two side-by-side tables.
  private drawLedgerTable(
    doc: PDFKit.PDFDocument,
    text: (
      str: string | number | null | undefined,
      x: number,
      y: number,
      opts?: PDFKit.Mixins.TextOptions,
    ) => unknown,
    opts: {
      title: string;
      x: number;
      y: number;
      width: number;
      rows: PayrollLine[];
      color: string;
      totalLabel: string;
      totalValue: number;
      ytdMap?: Record<string, number>;
      ytdTotal?: number;
      showYtd: boolean;
      nameColW: number;
      amtColW: number;
      ytdColW: number;
      rowH: number;
      fontSize: number;
      fonts: { regular: string; bold: string };
      money: (n: number | null | undefined) => string;
    },
  ): number {
    const {
      title,
      x,
      y,
      width,
      rows,
      color,
      totalLabel,
      totalValue,
      ytdMap,
      ytdTotal,
      showYtd,
      nameColW,
      amtColW,
      ytdColW,
      rowH,
      fontSize,
      fonts,
      money,
    } = opts;

    doc.font(fonts.bold).fontSize(9).fillColor(color);
    text(title, x, y, { width });
    let ry = y + 15;
    doc.font(fonts.bold).fontSize(6.3).fillColor(INK_400);
    text('COMPONENT', x, ry, { width: nameColW });
    text('AMOUNT', x + nameColW, ry, { width: amtColW, align: 'right' });
    if (showYtd)
      text('YTD', x + nameColW + amtColW, ry, {
        width: ytdColW,
        align: 'right',
      });
    ry += 10;
    doc
      .moveTo(x, ry)
      .lineTo(x + width, ry)
      .strokeColor('#eef0f4')
      .stroke();
    ry += 4;

    if (rows.length === 0) {
      doc.font(fonts.regular).fontSize(fontSize).fillColor(INK_400);
      text('No components configured', x, ry, { width });
      ry += rowH;
    }
    for (const r of rows) {
      doc.font(fonts.regular).fontSize(fontSize).fillColor(INK_900);
      text(this.fitText(doc, r.name, nameColW), x, ry, { width: nameColW });
      text(money(r.amount), x + nameColW, ry, {
        width: amtColW,
        align: 'right',
      });
      if (showYtd) {
        const ytdVal = ytdMap ? ytdMap[r.code] : null;
        doc.fillColor(INK_600);
        text(ytdVal != null ? money(ytdVal) : '-', x + nameColW + amtColW, ry, {
          width: ytdColW,
          align: 'right',
        });
      }
      ry += rowH;
      if (r.note) {
        doc.font(fonts.regular).fontSize(5.6).fillColor(INK_400);
        text(this.fitText(doc, r.note, nameColW + amtColW), x + 4, ry - 3, {
          width: nameColW + amtColW,
        });
        ry += 6;
      }
    }

    doc
      .moveTo(x, ry)
      .lineTo(x + width, ry)
      .strokeColor(BORDER)
      .stroke();
    ry += 5;
    doc.font(fonts.bold).fontSize(8.3).fillColor(INK_900);
    text(totalLabel, x, ry, { width: nameColW });
    text(money(totalValue), x + nameColW, ry, {
      width: amtColW,
      align: 'right',
    });
    if (showYtd) {
      doc.fontSize(7.3).fillColor(INK_600);
      text(
        ytdTotal != null ? money(ytdTotal) : '-',
        x + nameColW + amtColW,
        ry,
        { width: ytdColW, align: 'right' },
      );
    }
    return ry + rowH;
  }

  // pdfkit's built-in `ellipsis` option is unreliable combined with
  // `lineBreak: false` — measuring and trimming manually with
  // doc.widthOfString() guarantees single-line output regardless. Must be
  // called with the font/fontSize already set on `doc` for this text.
  private fitText(
    doc: PDFKit.PDFDocument,
    str: string | number | null | undefined,
    maxWidth: number,
  ): string {
    const s = String(str ?? '');
    if (doc.widthOfString(s) <= maxWidth) return s;
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (doc.widthOfString(`${s.slice(0, mid)}…`) <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? `${s.slice(0, lo)}…` : '…';
  }
}
