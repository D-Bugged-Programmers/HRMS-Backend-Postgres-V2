import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import type { Response } from 'express';
import { attachWatermark } from '../common/pdf-watermark';

// Pure port of the original release's reportController module export helpers —
// every report in this module funnels through sendReport so Excel/CSV/PDF
// handling stays consistent and in one place.

export interface ReportColumn {
  header: string;
  key: string;
  width?: number;
  /** Offered in the column picker; in the file only when picked. */
  optional?: boolean;
}

export type ReportFormat = 'xlsx' | 'csv' | 'pdf';

const SR_NO_KEY = '__srNo';
const PREVIEW_ROWS = 20;
export const NO_DATA_MESSAGE = 'There is no data to download for the selected period and filters.';

// ExcelJS's addImage only accepts these three raster formats — sniffed from
// the file's magic bytes rather than trusting a stored extension/mimetype,
// since branding uploads accept any image type (an SVG or WEBP Report Logo
// is valid to upload, just not embeddable here). Returns null for anything
// else, and every caller treats that as "skip the logo" rather than erroring.
export function detectRasterExtension(
  buffer: Buffer,
): 'png' | 'jpeg' | 'gif' | null {
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'jpeg';
  }
  if (
    buffer.length >= 6 &&
    (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buffer.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'gif';
  }
  return null;
}

// Spreadsheet apps evaluate a cell that starts with = + - @ (or a leading
// tab/CR) as a formula. Prefixing such strings with an apostrophe forces
// them to be read as literal text (CSV/formula injection). Idempotent.
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
// A lone dash ("no value"), a signed number ("-250", "+91 98765 43210") is data, not a formula: guarding it put a
// visible apostrophe in front of every empty cell ("'-"). Anything with an operator or letters after the sign still is.
const PLAIN_SIGNED_VALUE_RE = /^(?:[+-]\s*[\d.,\s]*|-+)$/;
export function sanitizeSpreadsheetValue<T>(value: T): T {
  if (
    typeof value === 'string' &&
    FORMULA_TRIGGER_RE.test(value) &&
    !PLAIN_SIGNED_VALUE_RE.test(value)
  ) {
    return `'${value}` as T;
  }
  return value;
}

function sanitizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = sanitizeSpreadsheetValue(value);
  }
  return out;
}

function sanitizeWorkbookCells(workbook: ExcelJS.Workbook): void {
  workbook.eachSheet((ws) =>
    ws.eachRow((r) =>
      r.eachCell((cell) => {
        if (typeof cell.value === 'string') {
          cell.value = sanitizeSpreadsheetValue(cell.value);
        }
      }),
    ),
  );
}

// Excel limits: a sheet name is at most 31 characters and cannot hold : \\ / ? * [ ].
function sheetNameOf(title: string): string {
  return (
    title
      .replace(/[:\\/?*[\]]/g, ' ')
      .slice(0, 31)
      .trim() || 'Report'
  );
}

// A column wide enough for its header and its longest value (in characters), within sensible limits.
function fitWidth(
  column: ReportColumn,
  rows: Record<string, unknown>[],
): number {
  let longest = column.header.length;
  for (const row of rows.slice(0, 500)) {
    const value = row[column.key];
    const text =
      value instanceof Date
        ? value.toISOString().slice(0, 10)
        : typeof value === 'string' || typeof value === 'number'
          ? String(value)
          : '';
    if (text.length > longest) longest = text.length;
  }
  return Math.min(50, Math.max(column.width ?? 10, longest + 2));
}

export function buildWorkbook(
  title: string,
  columns: ReportColumn[],
  rows: Record<string, unknown>[],
  subtitle?: string,
  logoBuffer?: Buffer | null,
  // A CSV is the bare table (header on line 1); an .xlsx is laid out for reading: logo, title and subtitle each on
  // their own row above the table, then a styled header that stays in view and filters, and columns sized to fit.
  opts: { styled?: boolean } = {},
): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetNameOf(title));
  sheet.columns = columns.map((c) => ({
    key: c.key,
    width: opts.styled ? fitWidth(c, rows) : c.width,
  }));

  if (!opts.styled) {
    sheet.addRow(columns.map((c) => c.header)).font = { bold: true };
    rows.forEach((row) => sheet.addRow(sanitizeRow(row)));
    return workbook;
  }

  let next = 1;
  const extension = logoBuffer ? detectRasterExtension(logoBuffer) : null;
  if (logoBuffer && extension) {
    // The logo gets a row of its own: it used to float over the subtitle and the first header.
    const imageId = workbook.addImage({
      buffer: logoBuffer as unknown as ExcelJS.Buffer,
      extension,
    });
    sheet.addImage(imageId, {
      tl: { col: 0.1, row: 0.1 },
      ext: { width: 48, height: 48 },
    });
    sheet.getRow(1).height = 42;
    next = 2;
  }
  const titleCell = sheet.getCell(next, 1);
  titleCell.value = sanitizeSpreadsheetValue(title);
  titleCell.font = { bold: true, size: 14 };
  sheet.getRow(next).height = 22;
  next += 1;
  if (subtitle) {
    const subtitleCell = sheet.getCell(next, 1);
    subtitleCell.value = sanitizeSpreadsheetValue(subtitle);
    subtitleCell.font = { italic: true, color: { argb: 'FF555555' } };
    next += 1;
  }
  next += 1; // a blank line before the table

  const headerRowNo = next;
  const headerRow = sheet.getRow(headerRowNo);
  headerRow.values = columns.map((c) => c.header);
  headerRow.height = 32;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true };
    cell.alignment = { vertical: 'middle', wrapText: true };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFEFEFF5' },
    };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF9A9AB0' } } };
  });
  // Long text wraps inside its column (a column is at most 50 characters wide) instead of running into the next one.
  rows.forEach((row) => {
    sheet.addRow(sanitizeRow(row)).alignment = { vertical: 'top', wrapText: true };
  });
  sheet.views = [{ state: 'frozen', ySplit: headerRowNo }];
  sheet.autoFilter = {
    from: { row: headerRowNo, column: 1 },
    to: { row: headerRowNo, column: Math.max(1, columns.length) },
  };
  return workbook;
}

// Renders a simple table-style PDF for a report (header row + rows),
// paginating when content overflows a page.
export function renderPdfTable(
  res: Response,
  title: string,
  columns: ReportColumn[],
  rows: Record<string, unknown>[],
  filename: string,
  subtitle?: string,
  logoBuffer?: Buffer | null,
  watermarkEnabled?: boolean,
): void {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=${filename}.pdf`);

  // The first page is added once the columns are measured: a table too wide for A4 goes on a larger sheet.
  const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape', autoFirstPage: false });
  doc.pipe(res);
  const cellText = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? ''));
  const sample = rows.slice(0, 300);
  const PAD = 6;
  const measure = (size: number) => {
    const mins: number[] = [];
    const prefs: number[] = [];
    columns.forEach((c) => {
      doc.font('Helvetica-Bold').fontSize(size);
      let min = Math.max(...c.header.split(/\s+/).map((w) => doc.widthOfString(w)));
      let pref = Math.min(doc.widthOfString(c.header), 110);
      doc.font('Helvetica').fontSize(size);
      for (const row of sample) {
        const t = cellText(row[c.key]);
        if (!t) continue;
        min = Math.max(min, ...t.split(/\s+/).map((w) => doc.widthOfString(w)));
        pref = Math.max(pref, Math.min(doc.widthOfString(t), 160));
      }
      mins.push(min + PAD);
      prefs.push(Math.max(min, pref) + PAD);
    });
    return { mins, prefs };
  };
  // Landscape widths in points. A4 is preferred; the font shrinks to 6 before moving up a sheet size.
  const SHEETS = [['A4', 842], ['A3', 1191], ['A2', 1684], ['A1', 2384]] as const;
  let sheet: string = 'A4';
  let fontSize = 8;
  let mins: number[] = [];
  let prefs: number[] = [];
  for (const [name, width] of SHEETS) {
    sheet = name;
    fontSize = 8;
    ({ mins, prefs } = measure(fontSize));
    while (mins.reduce((x, y) => x + y, 0) > width - 60 && fontSize > 6) {
      fontSize -= 0.5;
      ({ mins, prefs } = measure(fontSize));
    }
    if (mins.reduce((x, y) => x + y, 0) <= width - 60) break;
  }
  doc.options.size = sheet;
  doc.addPage();
  if (watermarkEnabled) attachWatermark(doc, logoBuffer);
  doc.font('Helvetica');

  if (logoBuffer) {
    try {
      // pdfkit only decodes PNG/JPEG — an SVG or WEBP Report Logo (branding
      // uploads accept any image type) throws here; caught and skipped
      // rather than failing the whole report, same convention payslip-pdf
      // .service.ts already uses for the payslip's own company logo.
      doc.image(logoBuffer, 30, 20, { fit: [36, 36] });
    } catch {
      // Unsupported image format — continue without a logo.
    }
  }
  doc.fontSize(16).text(title, { align: 'center' });
  if (subtitle) {
    doc
      .fontSize(9)
      .font('Helvetica-Oblique')
      .text(subtitle, { align: 'center' });
    doc.font('Helvetica');
  }
  doc.moveDown(0.5);

  const pageWidth = doc.page.width - 60;
  // Column widths from what is in them: each is at least as wide as its longest word (so no word, ID or number is ever
  // split) and the spare room goes to the columns with the most text.
  const minTotal = mins.reduce((x, y) => x + y, 0);
  const prefTotal = prefs.reduce((x, y) => x + y, 0);
  const colWidths =
    prefTotal <= pageWidth
      ? prefs.map((p) => (p * pageWidth) / prefTotal)
      : minTotal >= pageWidth
        ? mins.map((m) => (m * pageWidth) / minTotal)
        : mins.map((m, i) => m + ((prefs[i] - m) * (pageWidth - minTotal)) / (prefTotal - minTotal));
  const colX = colWidths.map((_, i) => colWidths.slice(0, i).reduce((x, y) => x + y, 0));
  doc.font('Helvetica');
  const startX = 30;
  let y = doc.y;

  // Cells wrap onto extra lines (nothing is cut off with an ellipsis); a row that would not fit the page moves to the
  // next one, and the header row is repeated at the top of every page.
  const headerValues = columns.map((c) => c.header);
  const drawRow = (
    values: (string | number | boolean | null | undefined)[],
    isHeader = false,
  ) => {
    doc.fontSize(fontSize).font(isHeader ? 'Helvetica-Bold' : 'Helvetica');
    const texts = values.map((val) => String(val ?? ''));
    const widthOf = (i: number) => Math.max(8, colWidths[i] - PAD + 2);
    const rowHeight = Math.max(
      16,
      ...texts.map((t, i) => doc.heightOfString(t, { width: widthOf(i) }) + 6),
    );
    if (!isHeader && y + rowHeight > doc.page.height - 40) {
      doc.addPage();
      y = 40;
      drawRow(headerValues, true);
      doc.fontSize(fontSize).font('Helvetica');
    }
    texts.forEach((t, i) => {
      doc.text(t, startX + colX[i], y, { width: widthOf(i) });
    });
    y += rowHeight;
  };

  drawRow(headerValues, true);
  doc
    .moveTo(startX, y - 4)
    .lineTo(startX + pageWidth, y - 4)
    .stroke();

  rows.forEach((row) => {
    drawRow(
      columns.map(
        (c) => row[c.key] as string | number | boolean | null | undefined,
      ),
    );
  });

  doc.end();
}

// Every date in a report reads DD-MM-YYYY: a YYYY-MM-DD string, and a date-time (a Date or an ISO string) as
// DD-MM-YYYY HH:mm in the organization's timezone (a value at exactly midnight UTC is a stored date, shown date only).
const pad2 = (n: number) => String(n).padStart(2, '0');
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_WITH_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})(:\d{2})?$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
// The org's Time Format (Organization Settings): '24' = 18:30, '12' = 06:30 PM.
let reportHour12 = false;
const clock = (h: number, m: number) =>
  reportHour12 ? `${pad2(h % 12 || 12)}:${pad2(m)} ${h >= 12 ? 'PM' : 'AM'}` : `${pad2(h)}:${pad2(m)}`;
function formatInstant(d: Date, timeZone: string): string {
  if (Number.isNaN(d.getTime())) return '';
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) {
    return `${pad2(d.getUTCDate())}-${pad2(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`;
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.day}-${parts.month}-${parts.year} ${clock(Number(parts.hour), Number(parts.minute))}`;
}
export function reportDateValue(value: unknown, timeZone = 'Asia/Kolkata'): unknown {
  if (value instanceof Date) return formatInstant(value, timeZone);
  if (typeof value !== 'string') return value;
  const m = DATE_ONLY.exec(value);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  const t = DATE_WITH_TIME.exec(value);
  if (t) return `${t[3]}-${t[2]}-${t[1]} ${clock(Number(t[4].slice(0, 2)), Number(t[4].slice(3, 5)))}`;
  // A shift range such as "09:30 - 18:30" follows the Time Format too.
  const range = /^(.*?)\b([01]\d|2[0-3]):([0-5]\d)\s*([-–])\s*([01]\d|2[0-3]):([0-5]\d)\b(.*)$/.exec(value);
  if (range) return `${range[1]}${clock(Number(range[2]), Number(range[3]))} ${range[4]} ${clock(Number(range[5]), Number(range[6]))}${range[7]}`;
  if (ISO_DATETIME.test(value)) return formatInstant(new Date(value), timeZone);
  return value;
}
// A code such as WEEKLY_OFF or PAYROLL_TEMPLATE_SET_DEFAULT in a status / role / type / action column reads as words.
const CODE_COLUMN = /^(status|role|action|type|source|.* status|.* type|leave type code)$/i;
const CODE_VALUE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;
const KEEP_UPPER = new Set(['HR', 'PF', 'ESI', 'ESIC', 'PT', 'LWF', 'NPS', 'TDS', 'CTC', 'LOP', 'WFH', 'OT', 'UAN', 'PAN', 'HRA', 'DA', 'EMI', 'ID']);
export function readableCode(v: string): string {
  const words = v.split('_').map((w) => (KEEP_UPPER.has(w) ? w : w.toLowerCase()));
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
// Details stored as JSON ({"module":"PF","effectiveFrom":"2026-12-01"}) read as "Module: PF; Effective from: 01-12-2026".
function readableJson(v: string, timeZone?: string): string {
  try {
    const obj = JSON.parse(v);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return v;
    return Object.entries(obj)
      .filter(([, x]) => x !== null && x !== undefined && x !== '')
      .map(([k, x]) => {
        const key = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
        const val = typeof x === 'object' ? JSON.stringify(x) : String(reportDateValue(x, timeZone));
        return `${key.charAt(0).toUpperCase()}${key.slice(1)}: ${val}`;
      })
      .join('; ');
  } catch {
    return v;
  }
}
function readableCell(header: string, value: unknown, timeZone?: string): unknown {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) && !Number.isInteger(value) ? Math.round(value * 100) / 100 : value;
  if (typeof value === 'string') {
    if (value.startsWith('{') && value.endsWith('}')) return readableJson(value, timeZone);
    if (CODE_COLUMN.test(header) && CODE_VALUE.test(value) && value.length > 1) return readableCode(value);
  }
  return reportDateValue(value, timeZone);
}

// Dates written inside text (a subtitle such as "in force on 2026-11-30").
const reportDatesInText = (text: string) => text.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, '$3-$2-$1');

export interface SendReportInput {
  title: string;
  // The organization's timezone, for date-times (see reportDateValue). Defaults to India.
  timeZone?: string;
  // The organization's Time Format: '12' (06:30 PM) or '24' (18:30, the default).
  timeFormat?: '12' | '24';
  subtitle?: string;
  // Org's Branding > Report Logo, already read as bytes — see
  // report-branding.ts's sendReportBranded(), the entry point every
  // report controller actually calls (this stays a plain optional field
  // here so report-export.ts itself never needs to know about Prisma/file
  // storage).
  logoBuffer?: Buffer | null;
  // Organization Settings > Branding > "Watermark this logo on generated
  // documents" — same org-level toggle letters/payslips honor. PDF export
  // only; csv/xlsx have no page to watermark.
  watermarkEnabled?: boolean;
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
  filename: string;
  format: ReportFormat;
}

// Single entry point used by every report in this module. Prefer
// sendReportBranded() (report-branding.ts) at actual call sites — it wraps
// this with the org's Report Logo already resolved.
export async function sendReport(
  res: Response,
  {
    title,
    subtitle,
    logoBuffer,
    watermarkEnabled,
    columns,
    rows,
    filename,
    format,
    timeZone,
    timeFormat,
  }: SendReportInput,
): Promise<void> {
  reportHour12 = timeFormat === '12';
  // Readable in every format: dates DD-MM-YYYY, codes as words, Yes / No, no raw JSON, numbers to 2 decimals.
  const headerOf = new Map(columns.map((c) => [c.key, c.header]));
  rows = rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, readableCell(headerOf.get(k) ?? k, v, timeZone)])));
  if (subtitle) subtitle = reportDatesInText(subtitle);
  // The report's own columns are the menu for the column picker: ?listColumns=1 answers with them instead of a file, and ?cols=a,b
  // keeps only those (in the report's own order). Unknown keys are ignored; if none match, every column is kept.
  const asked = (res as { locals?: { reportColumns?: { cols: string[]; list: boolean; preview?: boolean } } }).locals?.reportColumns;
  if (asked?.list) {
    res.json({ columns: columns.map((c) => ({ key: c.key, header: c.header, ...(c.optional && { optional: true }) })) });
    return;
  }
  const picked = asked?.cols ?? [];
  const chosen = columns.filter((c) => picked.includes(c.key));
  columns = chosen.length > 0 ? chosen : columns.filter((c) => !c.optional);
  // ?previewRows=1 shows on screen what the file would hold.
  if (asked?.preview) {
    res.json({
      columns: columns.map((c) => ({ key: c.key, header: c.header })),
      rows: rows.slice(0, PREVIEW_ROWS).map((r) => Object.fromEntries(columns.map((c) => [c.key, r[c.key] ?? '']))),
      total: rows.length,
      subtitle: subtitle ?? '',
    });
    return;
  }
  // Nothing to put in it: say so instead of handing over an empty file. (A scheduled e-mail has no status() and still sends.)
  if (rows.length === 0 && typeof (res as Partial<Response>).status === 'function') {
    res.status(404).json({ message: NO_DATA_MESSAGE });
    return;
  }
  // Excel and PDF are read by people: every row is numbered. A CSV stays exactly the report's own columns, since it is
  // often uploaded elsewhere (a bank's bulk-payment portal, another system) where an extra first column would break it.
  if (format !== 'csv' && !columns.some((c) => c.key === SR_NO_KEY)) {
    columns = [{ header: 'Sr. No.', key: SR_NO_KEY, width: 7 }, ...columns];
    rows = rows.map((row, i) => ({ [SR_NO_KEY]: i + 1, ...row }));
  }
  if (format === 'pdf') {
    renderPdfTable(
      res,
      title,
      columns,
      rows,
      filename,
      subtitle,
      logoBuffer,
      watermarkEnabled,
    );
    return;
  }
  // A CSV is for machines: the header must be line 1, so the title, subtitle and logo are left out of it.
  const workbook =
    format === 'csv'
      ? buildWorkbook(title, columns, rows)
      : buildWorkbook(title, columns, rows, subtitle, logoBuffer, {
          styled: true,
        });
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=${filename}.csv`,
    );
    sanitizeWorkbookCells(workbook);
    const csv = await workbook.csv.writeBuffer();
    // UTF-8 BOM so Excel detects the encoding (non-ASCII names etc.).
    const buffer = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(csv),
    ]);
    res.send(buffer);
  } else {
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=${filename}.xlsx`,
    );
    const buffer = await workbook.xlsx.writeBuffer();
    res.send(buffer);
  }
}
