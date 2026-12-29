import { dateTokenText, formatDocumentNumber } from './document-numbering';
import { validateSectionData } from './org-settings-validation';

describe('custom date layouts in a document number', () => {
  const day = new Date(2026, 11, 9); // 9 Dec 2026

  it('fills any mix of DD, MM, YYYY, YY, MON and MONTH', () => {
    expect(formatDocumentNumber('NDA-{DD-MM-YY}-{0001}', 7, day)).toBe('NDA-09-12-26-0007');
    expect(formatDocumentNumber('X-{MM-DD-YYYY}-{001}', 1, day)).toBe('X-12-09-2026-001');
    expect(formatDocumentNumber('X-{YYYY/MM/DD}-{001}', 1, day)).toBe('X-2026/12/09-001');
    expect(formatDocumentNumber('X-{DD.MM.YYYY}-{001}', 1, day)).toBe('X-09.12.2026-001');
    expect(formatDocumentNumber('X-{DDMMYYYY}-{001}', 1, day)).toBe('X-09122026-001');
    expect(formatDocumentNumber('X-{DD MON YYYY}-{001}', 1, day)).toBe('X-09 Dec 2026-001');
  });

  it('keeps the existing layouts as they were', () => {
    expect(formatDocumentNumber('PS-{DD_MM_YYYY}-{00001}', 3, day)).toBe('PS-09_12_2026-00003');
    expect(formatDocumentNumber('A-{YYYY-MM-DD}-{01}', 3, day)).toBe('A-2026-12-09-03');
  });

  it('does not treat other words as a date', () => {
    expect(dateTokenText('EMPID', day)).toBeNull();
    expect(dateTokenText('HELLO', day)).toBeNull();
    expect(formatDocumentNumber('X-{HELLO}-{01}', 1, day)).toBe('X-{HELLO}-01');
  });

  it('is accepted by the settings validation, and a made-up word is not', () => {
    const doc = (format: string) => ({ documentNumbering: { nda: { label: 'NDA', format, counter: 0, resetRule: 'yearly', lastPeriodKey: null } } });
    expect(() => validateSectionData(doc('NDA-{DD.MM.YY}-{00001}'))).not.toThrow();
    expect(() => validateSectionData(doc('NDA-{MM-DD-YYYY}-{00001}'))).not.toThrow();
    expect(() => validateSectionData(doc('NDA-{HELLO}-{00001}'))).toThrow(/unknown/);
  });
});
