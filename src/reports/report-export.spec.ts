import { PassThrough } from 'stream';
import * as ExcelJS from 'exceljs';
import {
  buildWorkbook,
  renderPdfTable,
  sanitizeSpreadsheetValue,
  sendReport,
} from './report-export';

describe('sanitizeSpreadsheetValue', () => {
  it('guards text that a spreadsheet would run as a formula', () => {
    expect(sanitizeSpreadsheetValue('=SUM(A1:A9)')).toBe("'=SUM(A1:A9)");
    expect(sanitizeSpreadsheetValue('@cmd')).toBe("'@cmd");
    expect(sanitizeSpreadsheetValue('+cmd|calc')).toBe("'+cmd|calc");
    expect(sanitizeSpreadsheetValue('-2+3')).toBe("'-2+3");
    expect(sanitizeSpreadsheetValue('-2-3')).toBe("'-2-3");
    expect(sanitizeSpreadsheetValue('-1-1 Minus')).toBe("'-1-1 Minus");
    expect(sanitizeSpreadsheetValue('\tcmd')).toBe("'\tcmd");
  });

  it('leaves an empty-value dash alone instead of showing "\'-"', () => {
    expect(sanitizeSpreadsheetValue('-')).toBe('-');
    expect(sanitizeSpreadsheetValue('--')).toBe('--');
  });

  it('leaves signed numbers and phone numbers alone', () => {
    expect(sanitizeSpreadsheetValue('-250')).toBe('-250');
    expect(sanitizeSpreadsheetValue('-1,250.50')).toBe('-1,250.50');
    expect(sanitizeSpreadsheetValue('+91 98765 43210')).toBe('+91 98765 43210');
  });

  it('leaves ordinary text and non-strings alone', () => {
    expect(sanitizeSpreadsheetValue('Basic Salary')).toBe('Basic Salary');
    expect(sanitizeSpreadsheetValue(42)).toBe(42);
    expect(sanitizeSpreadsheetValue(null)).toBeNull();
  });
});

describe('report export layout', () => {
  const columns = [
    { header: 'Name', key: 'name' },
    { header: 'Notes', key: 'notes' },
  ];

  it('puts the CSV header on line 1 (the subtitle is left out of a CSV)', async () => {
    let body = '';
    const res = {
      setHeader: () => undefined,
      send: (b: Buffer) => {
        body = b.toString('utf8');
      },
    };
    await sendReport(res as never, {
      title: 'T',
      subtitle: 'Establishment: Example Co',
      columns,
      rows: [{ name: 'A', notes: 'x' }],
      filename: 'f',
      format: 'csv',
    });
    const text = body.replace(/^\uFEFF/, '');
    expect(text.split('\n')[0]).toBe('Name,Notes');
    expect(text).not.toContain('Establishment');
  });

  it('wraps long PDF cells and flows onto more pages without throwing', async () => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));
    const res = Object.assign(out, { setHeader: () => undefined });
    const longText = 'word '.repeat(80);
    renderPdfTable(
      res as never,
      'T',
      columns,
      Array.from({ length: 60 }, (_, i) => ({
        name: `Row ${i}`,
        notes: longText,
      })),
      'f',
    );
    await new Promise((r) => out.on('end', r));
    const pdf = Buffer.concat(chunks).toString('latin1');
    expect(pdf.startsWith('%PDF')).toBe(true);
    expect((pdf.match(/\/Type \/Page\b/g) ?? []).length).toBeGreaterThan(3);
  });
});

describe('xlsx layout', () => {
  // A 1x1 PNG, enough to be embedded.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const columns = [
    { header: 'UAN', key: 'uan', width: 10 },
    { header: 'EPF Contribution (Employee)', key: 'epf', width: 10 },
  ];
  const rows = [{ uan: '100123456789', epf: 1800 }];

  it('puts the logo, title and subtitle on rows of their own above a styled, frozen, filterable header', () => {
    const wb = buildWorkbook(
      'PF ECR',
      columns,
      rows,
      'Establishment Code: PUPUN1234567000',
      PNG,
      { styled: true },
    );
    const sheet = wb.worksheets[0];
    expect(sheet.getRow(1).getCell(1).value).toBeNull(); // the logo's row
    expect(sheet.getCell(2, 1).value).toBe('PF ECR');
    expect(sheet.getCell(3, 1).value).toBe(
      'Establishment Code: PUPUN1234567000',
    );
    expect(sheet.getCell(5, 1).value).toBe('UAN');
    expect(sheet.getCell(5, 1).font?.bold).toBe(true);
    expect(sheet.getCell(5, 2).alignment?.wrapText).toBe(true);
    expect(sheet.getCell(6, 1).value).toBe('100123456789');
    expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 5 });
    // Wide enough for the long header and the 12-digit UAN.
    expect(sheet.getColumn(1).width).toBeGreaterThanOrEqual(14);
    expect(sheet.getColumn(2).width).toBeGreaterThanOrEqual(29);
  });

  it('without a logo the title is on row 1; a CSV workbook is just the table', () => {
    const styled = buildWorkbook('PF ECR', columns, rows, undefined, null, {
      styled: true,
    }).worksheets[0];
    expect(styled.getCell(1, 1).value).toBe('PF ECR');
    expect(styled.getCell(3, 1).value).toBe('UAN');
    const csv = buildWorkbook('PF ECR', columns, rows).worksheets[0];
    expect(csv.getCell(1, 1).value).toBe('UAN');
    expect(csv.getCell(2, 1).value).toBe('100123456789');
  });
});

describe('Sr. No. and wrapping', () => {
  const columns = [
    { header: 'Name', key: 'name' },
    { header: 'Notes', key: 'notes' },
  ];
  const rows = [
    { name: 'A', notes: 'x' },
    { name: 'B', notes: 'a long note '.repeat(10) },
  ];
  const capture = () => {
    let body = Buffer.alloc(0);
    const res = { setHeader: () => undefined, send: (b: Buffer) => { body = Buffer.from(b); } };
    return { res, body: () => body };
  };

  it('numbers every row of an Excel report and wraps long text', async () => {
    const c = capture();
    await sendReport(c.res as never, { title: 'T', columns, rows, filename: 'f', format: 'xlsx' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(c.body() as never);
    const sheet = wb.worksheets[0];
    expect(sheet.getCell(3, 1).value).toBe('Sr. No.');
    expect(sheet.getCell(3, 2).value).toBe('Name');
    expect(sheet.getCell(4, 1).value).toBe(1);
    expect(sheet.getCell(5, 1).value).toBe(2);
    expect(sheet.getCell(5, 3).alignment?.wrapText).toBe(true);
  });

  it('leaves a CSV as the report\'s own columns (it may be uploaded elsewhere)', async () => {
    const c = capture();
    await sendReport(c.res as never, { title: 'T', columns, rows, filename: 'f', format: 'csv' });
    expect(c.body().toString('utf8').replace(/^﻿/, '').split('\n')[0]).toBe('Name,Notes');
  });

  it('the column picker lists only the report\'s own columns', async () => {
    let listed: unknown;
    const res = { locals: { reportColumns: { cols: [], list: true } }, json: (b: unknown) => { listed = b; } };
    await sendReport(res as never, { title: 'T', columns, rows, filename: 'f', format: 'xlsx' });
    expect(listed).toEqual({ columns: [{ key: 'name', header: 'Name' }, { key: 'notes', header: 'Notes' }] });
  });
});

describe('report dates', () => {
  it('reads DD-MM-YYYY (date-times in the organization timezone)', async () => {
    const { reportDateValue } = jest.requireActual('./report-export');
    expect(reportDateValue('2026-11-27')).toBe('27-11-2026');
    expect(reportDateValue(new Date('2026-04-01T00:00:00.000Z'))).toBe('01-04-2026');
    expect(reportDateValue('2026-11-27T04:20:00.000Z', 'Asia/Kolkata')).toBe('27-11-2026 09:50');
    expect(reportDateValue('DP-00001')).toBe('DP-00001');
    expect(reportDateValue(1500)).toBe(1500);
  });
});

describe('readable report cells', () => {
  it('turns codes into words, booleans into Yes / No and JSON into text', async () => {
    let body = '';
    const res = { setHeader: () => undefined, send: (b: Buffer) => { body = b.toString('utf8'); } };
    await sendReport(res as never, {
      title: 'T',
      columns: [{ header: 'Status', key: 's' }, { header: 'Role', key: 'r' }, { header: 'Active', key: 'a' }, { header: 'Details', key: 'd' }, { header: 'Code', key: 'c' }],
      rows: [{ s: 'WEEKLY_OFF', r: 'HR', a: true, d: '{"module":"PF","effectiveFrom":"2026-12-01"}', c: 'LWF_EMPLOYER' }],
      filename: 'f',
      format: 'csv',
    });
    const line = body.replace(/^﻿/, '').split('\n')[1];
    expect(line).toBe('Weekly off,HR,Yes,Module: PF; Effective from: 01-12-2026,LWF_EMPLOYER');
  });
});

describe('report times follow the 12 / 24-hour setting', () => {
  const run = async (timeFormat: '12' | '24') => {
    let body = '';
    const res = { setHeader: () => undefined, send: (b: Buffer) => { body = b.toString('utf8'); } };
    await sendReport(res as never, {
      title: 'T', timeFormat, timeZone: 'Asia/Kolkata',
      columns: [{ header: 'When', key: 'w' }, { header: 'Shift', key: 's' }],
      rows: [{ w: '2026-11-27T13:00:00.000Z', s: '09:30 - 18:30' }],
      filename: 'f', format: 'csv',
    });
    return body.replace(/^﻿/, '').split('\n')[1];
  };
  it('12-hour', async () => expect(await run('12')).toBe('27-11-2026 06:30 PM,09:30 AM - 06:30 PM'));
  it('24-hour', async () => expect(await run('24')).toBe('27-11-2026 18:30,09:30 - 18:30'));
});

describe('very wide tables', () => {
  it('go on a larger sheet instead of splitting amounts', async () => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));
    const res = Object.assign(out, { setHeader: () => undefined });
    const columns = Array.from({ length: 40 }, (_, i) => ({ header: `COLUMN_${i}`, key: `c${i}`, width: 10 }));
    renderPdfTable(res as never, 'T', columns, [Object.fromEntries(columns.map((c) => [c.key, 1234567]))], 'f');
    await new Promise((r) => out.on('end', r));
    const box = /\/MediaBox \[0 0 ([\d.]+)/.exec(Buffer.concat(chunks).toString('latin1'));
    expect(Number(box?.[1])).toBeGreaterThan(842);
  });
});
