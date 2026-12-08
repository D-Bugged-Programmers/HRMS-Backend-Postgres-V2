// Purpose: Wires Organization Settings > Branding > Report Logo into every report/export in the app —
//   it was captured and validated but nothing actually read it (the upload hint claimed "Used on payroll/
//   HR/tax reports and PDFs", which wasn't true until this file existed).
// Responsibilities: Looks up the org's reportLogoUrl and reads its bytes; sendReportBranded() is the drop-in
//   replacement for report-export.ts's sendReport() that every report controller should call instead.
import type { Response } from 'express';
import { readStoredFile } from '../files/file-storage.config';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { sendReport, type SendReportInput } from './report-export';

// Offered (unticked) on every report that has an Employee ID, unless the report already has that column.
const EMPLOYEE_COLUMNS = [
  { header: 'Department', key: 'empDepartment', width: 18 },
  { header: 'Designation', key: 'empDesignation', width: 18 },
  { header: 'Joining Date', key: 'empJoiningDate', width: 14 },
  { header: 'Email', key: 'empEmail', width: 28 },
];

async function withEmployeeColumns(
  res: Response,
  scopedPrisma: Partial<Pick<ExtendedPrismaClient, 'user'>>,
  organizationId: string,
  input: SendReportInput,
): Promise<SendReportInput> {
  const idColumn = input.columns?.find((c) => c.header === 'Employee ID');
  if (!idColumn) return input;
  const taken = new Set(input.columns.map((c) => c.header.toLowerCase()));
  const extras = EMPLOYEE_COLUMNS.filter((c) => !taken.has(c.header.toLowerCase()));
  const columns = [...input.columns, ...extras.map((c) => ({ ...c, optional: true }))];
  const picked = (res as { locals?: { reportColumns?: { cols: string[] } } }).locals?.reportColumns?.cols ?? [];
  // The employees are looked up only when one of these columns was actually picked.
  if (!scopedPrisma.user || !extras.some((c) => picked.includes(c.key))) return { ...input, columns };
  const users = await scopedPrisma.user.findMany({
    where: { organizationId, employeeId: { in: [...new Set(input.rows.map((r) => String(r[idColumn.key] ?? '')))] } },
    select: { employeeId: true, designation: true, joiningDate: true, email: true, department: { select: { name: true } } },
  });
  const byId = new Map(users.map((u) => [u.employeeId, u]));
  const rows = input.rows.map((row) => {
    const u = byId.get(String(row[idColumn.key] ?? ''));
    return u
      ? { ...row, empDepartment: u.department?.name ?? '', empDesignation: u.designation, empJoiningDate: u.joiningDate.toISOString().slice(0, 10), empEmail: u.email }
      : row;
  });
  return { ...input, columns, rows };
}

// Drop-in replacement for sendReport() — every report controller endpoint
// should call this instead, so the org's Report Logo (and, if enabled,
// the watermark drawn from it — see common/pdf-watermark.ts) show up on
// every generated report without each individual report-building method
// (in ReportsService/PayrollReportsService/EmployeeTimelineController)
// needing to know or care about branding.
export async function sendReportBranded(
  res: Response,
  scopedPrisma: Pick<ExtendedPrismaClient, 'organization'> & Partial<Pick<ExtendedPrismaClient, 'user'>>,
  organizationId: string,
  input: SendReportInput,
): Promise<void> {
  const org = await scopedPrisma.organization.findFirst({
    where: { id: organizationId },
    select: { reportLogoUrl: true, companyLogoUrl: true, watermarkLogo: true, timezone: true, policies: true },
  });
  // The Report Logo when one was uploaded, otherwise the company logo - an org that only ever set the company logo
  // (the common case) still gets a logo and, if enabled, the watermark on its reports, as payslips and letters do.
  const logoKey = org?.reportLogoUrl || org?.companyLogoUrl;
  const logoBuffer = logoKey
    ? await readStoredFile(logoKey).catch(() => null)
    : null;
  const report = await withEmployeeColumns(res, scopedPrisma, organizationId, input);
  return sendReport(res, {
    ...report,
    logoBuffer,
    watermarkEnabled: org?.watermarkLogo ?? false,
    timeZone: input.timeZone ?? org?.timezone ?? 'Asia/Kolkata',
    timeFormat: (org?.policies as { timeFormat?: string } | null)?.timeFormat === '12' ? '12' : '24',
  });
}

// The org's Report Logo (company logo as the fallback) and whether the watermark is on, for single-document PDFs
// (e.g. Form 130) that are not routed through sendReport().
export async function loadReportBranding(
  scopedPrisma: Pick<ExtendedPrismaClient, 'organization'>,
  organizationId: string,
): Promise<{ logo: Buffer | null; watermarkEnabled: boolean }> {
  const org = await scopedPrisma.organization.findFirst({
    where: { id: organizationId },
    select: { reportLogoUrl: true, companyLogoUrl: true, watermarkLogo: true },
  });
  const key = org?.reportLogoUrl || org?.companyLogoUrl;
  return {
    logo: key ? await readStoredFile(key).catch(() => null) : null,
    watermarkEnabled: org?.watermarkLogo ?? false,
  };
}

export async function loadReportLogo(
  scopedPrisma: Pick<ExtendedPrismaClient, 'organization'>,
  organizationId: string,
): Promise<Buffer | null> {
  return (await loadReportBranding(scopedPrisma, organizationId)).logo;
}
