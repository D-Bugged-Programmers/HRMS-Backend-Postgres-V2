import { validateSectionData } from './org-settings-validation';

describe('India-only organization settings', () => {
  it('accepts India, IST, INR and +91 numbers', () => {
    expect(() =>
      validateSectionData({
        country: 'India',
        phone: '+91 98765 43210',
        mobile: '9876543210',
      }),
    ).not.toThrow();
    expect(() =>
      validateSectionData({
        policies: { timezone: 'Asia/Kolkata', currency: 'INR' },
      }),
    ).not.toThrow();
  });

  it('rejects any other country', () => {
    expect(() => validateSectionData({ country: 'United States' })).toThrow(
      /only India is supported/,
    );
    expect(() => validateSectionData({ country: '' })).toThrow(
      /only India is supported/,
    );
  });

  it('rejects another time zone or currency', () => {
    expect(() =>
      validateSectionData({ policies: { timezone: 'Europe/London' } }),
    ).toThrow(/only India is supported/);
    expect(() =>
      validateSectionData({ policies: { currency: 'USD' } }),
    ).toThrow(/only India is supported/);
  });

  it('rejects a phone number with another country code', () => {
    expect(() => validateSectionData({ phone: '+44 20 7946 0958' })).toThrow(
      /Indian number/,
    );
    expect(() => validateSectionData({ mobile: '+1 415 555 2671' })).toThrow(
      /Indian number/,
    );
    expect(() => validateSectionData({ phone: '+919876543210' })).not.toThrow();
  });

  it('rejects an Indian number that starts with 0 or is not a 10-digit mobile', () => {
    expect(() => validateSectionData({ phone: '+91 099999 99999' })).toThrow(
      /mobile number/,
    );
    expect(() => validateSectionData({ phone: '+911234567890' })).toThrow(
      /mobile number/,
    );
    expect(() => validateSectionData({ mobile: '98765' })).toThrow(
      /mobile number/,
    );
  });

  it('accepts Maharashtra or a blank state, rejects any other state', () => {
    expect(() => validateSectionData({ state: 'Maharashtra' })).not.toThrow();
    expect(() => validateSectionData({ state: '' })).not.toThrow();
    expect(() => validateSectionData({ state: 'Karnataka' })).toThrow(
      /configured for Maharashtra only/,
    );
  });
});

describe('document numbering {EMPID}', () => {
  const numbering = (type: string, format: string) => ({
    documentNumbering: {
      [type]: { label: 'X', format, resetRule: 'never', counter: 0 },
    },
  });

  it('accepts {EMPID} in a letter or payslip format', () => {
    expect(() =>
      validateSectionData(numbering('payslip', 'PS-{EMPID}-{YYYYMM}-{00001}')),
    ).not.toThrow();
  });

  it("refuses {EMPID} and {EMPNAME} in the employee ID's own format", () => {
    expect(() =>
      validateSectionData(numbering('employeeId', '{EMPID}-{00001}')),
    ).toThrow(/cannot contain \{EMPID\}, \{EMPNAME\} or \{FIRSTNAME\}/);
    expect(() =>
      validateSectionData(numbering('employeeId', 'E-{EMPNAME}-{00001}')),
    ).toThrow(/cannot contain/);
  });

  it('accepts {EMPNAME} after the counter in a payslip format', () => {
    expect(() =>
      validateSectionData(
        numbering('payslip', 'PS-{YYYYMM}-{00001}-{EMPID}-{EMPNAME}'),
      ),
    ).not.toThrow();
  });

  it('accepts month names and a first name, with no running number: Payslip_{FIRSTNAME}_{MON}', () => {
    for (const format of [
      'Payslip_{FIRSTNAME}_{MON}',
      'Payslip_{EMPNAME}_{MONTH_YYYY}',
      'PS-{MON_YYYY}-{00001}',
    ]) {
      expect(() =>
        validateSectionData(numbering('payslip', format)),
      ).not.toThrow();
    }
  });

  it('still needs a running number when nothing names the employee', () => {
    expect(() =>
      validateSectionData(numbering('payslip', 'Payslip_{MON}')),
    ).toThrow(/needs a counter/);
  });

  it('allows no running number when the format carries the Employee ID', () => {
    expect(() =>
      validateSectionData(numbering('payslip', 'PS-{YYYYMM}-{EMPID}')),
    ).not.toThrow();
  });

  it('refuses no running number without the Employee ID, and for the Employee ID itself', () => {
    expect(() =>
      validateSectionData(numbering('payslip', 'PS-{YYYYMM}')),
    ).toThrow(/needs a counter/);
    expect(() => validateSectionData(numbering('employeeId', 'DEMO'))).toThrow(
      /must contain a counter/,
    );
  });

  it('refuses two counters', () => {
    expect(() =>
      validateSectionData(numbering('payslip', 'PS-{0001}-{0002}')),
    ).toThrow(/only one counter/);
  });
});

describe('Policies: Work From Home days per month and negative balance mode', () => {
  const policies = (p: Record<string, unknown>) => () =>
    validateSectionData({ policies: p });

  it('accepts a whole number of days from 0 to 31, or blank for no limit', () => {
    expect(policies({ wfhDaysPerMonth: 4 })).not.toThrow();
    expect(policies({ wfhDaysPerMonth: 0 })).not.toThrow();
    expect(policies({ wfhDaysPerMonth: 31 })).not.toThrow();
    expect(policies({ wfhDaysPerMonth: '' })).not.toThrow();
    expect(policies({ wfhDaysPerMonth: null })).not.toThrow();
  });

  it('refuses a negative, fractional or too large allowance', () => {
    expect(policies({ wfhDaysPerMonth: -1 })).toThrow(/wfhDaysPerMonth/);
    expect(policies({ wfhDaysPerMonth: 2.5 })).toThrow(/wfhDaysPerMonth/);
    expect(policies({ wfhDaysPerMonth: 32 })).toThrow(/wfhDaysPerMonth/);
  });

  it('the negative leave balance mode must be one of the three choices', () => {
    expect(policies({ negativeLeaveBalanceMode: 'MARK_AS_LOP' })).not.toThrow();
    expect(policies({ negativeLeaveBalanceMode: 'UNLIMITED' })).not.toThrow();
    expect(policies({ negativeLeaveBalanceMode: 'FOREVER' })).toThrow(
      /negativeLeaveBalanceMode must be one of/,
    );
  });

  it('the leave encashment basis is Basic or Gross', () => {
    expect(policies({ leaveEncashmentBasis: 'BASIC' })).not.toThrow();
    expect(policies({ leaveEncashmentBasis: 'GROSS' })).not.toThrow();
    expect(policies({ leaveEncashmentBasis: 'CTC' })).toThrow(/leaveEncashmentBasis must be BASIC or GROSS/);
  });
});

describe('brand fonts', () => {
  it('accepts the listed heading and body fonts', () => {
    expect(() =>
      validateSectionData({ headingFont: 'Merriweather', bodyFont: 'Roboto' }),
    ).not.toThrow();
    expect(() =>
      validateSectionData({ headingFont: 'Plus Jakarta Sans', bodyFont: 'Inter' }),
    ).not.toThrow();
  });

  it('rejects fonts outside the list (for example one with no rupee sign)', () => {
    expect(() => validateSectionData({ bodyFont: 'Open Sans' })).toThrow(/bodyFont must be one of/);
    expect(() => validateSectionData({ headingFont: 'Comic Sans' })).toThrow(/headingFont must be one of/);
  });

  it('keeps the serif for headings only', () => {
    expect(() => validateSectionData({ bodyFont: 'Merriweather' })).toThrow(/bodyFont must be one of/);
  });
});

describe('company overtime: approver limit per day', () => {
  const ot = (policy: Record<string, unknown>) =>
    validateSectionData({ orgPayrollAttendancePrefs: { overtimePolicy: policy } });
  it('accepts a limit at or above the daily cap, refuses one below it', () => {
    expect(() => ot({ maxHoursPerDay: 6, approverMaxHoursPerDay: 7 })).not.toThrow();
    expect(() => ot({ maxHoursPerDay: 6, approverMaxHoursPerDay: 5 })).toThrow(/approver limit/);
    expect(() => ot({ approverMaxHoursPerDay: 30 })).toThrow();
  });
});
