import { isLoanEligible, loanIneligibilityReason } from './loan-eligibility';

describe('loan eligibility', () => {
  it('a confirmed, permanent employee is eligible', () => {
    expect(isLoanEligible({ employmentStatus: 'CONFIRMED', employeeType: 'permanent' })).toBe(true);
  });
  it.each(['PROBATION', 'EXTENDED_PROBATION', 'ONBOARDING', 'NOTICE_PERIOD', 'ON_HOLD'])(
    '%s is not eligible',
    (employmentStatus) => {
      expect(isLoanEligible({ employmentStatus, employeeType: 'permanent' })).toBe(false);
    },
  );
  it.each(['intern', 'trainee', 'contract', 'probation'])('a confirmed %s is not eligible', (employeeType) => {
    expect(isLoanEligible({ employmentStatus: 'CONFIRMED', employeeType })).toBe(false);
  });
});

describe('loanIneligibilityReason', () => {
  it('is null for a confirmed permanent employee', () => {
    expect(loanIneligibilityReason({ employmentStatus: 'CONFIRMED', employeeType: 'permanent' })).toBeNull();
  });
  it('names the status when not confirmed', () => {
    expect(loanIneligibilityReason({ employmentStatus: 'PROBATION', employeeType: 'permanent' })).toBe('Employment status is Probation, not Confirmed.');
  });
  it('names the category when not permanent', () => {
    expect(loanIneligibilityReason({ employmentStatus: 'CONFIRMED', employeeType: 'third_party_payroll' })).toBe('Employee category is Third party payroll, not Permanent.');
  });
  it('names both when both fail', () => {
    expect(loanIneligibilityReason({ employmentStatus: 'PROBATION', employeeType: 'contract' })).toBe('Employment status is Probation, not Confirmed; Employee category is Contract, not Permanent.');
  });
});
