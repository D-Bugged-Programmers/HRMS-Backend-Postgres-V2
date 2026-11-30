import { checkPolicyLimits } from './leave-rules';
import { isEligible } from '../leave-balances/leave-eligibility';
import { computeCarriedInExpiryFrom } from '../leave-balances/leave-balance-math';

const req = (start: string, end: string, days: number) => ({ leaveTypeId: 'PL', leaveTypeName: 'Privilege Leave', startDate: start, endDate: end, totalDays: days });

describe('company leave-policy limits', () => {
  it('PL at most twice a calendar year', () => {
    const others = [{ leaveTypeId: 'PL', startDate: '2026-05-04', endDate: '2026-05-08', totalDays: 5 }, { leaveTypeId: 'PL', startDate: '2026-08-03', endDate: '2026-08-05', totalDays: 3 }];
    expect(checkPolicyLimits({ maxRequestsPerYear: 2 }, req('2026-11-02', '2026-11-04', 3), others)).toHaveLength(1);
    expect(checkPolicyLimits({ maxRequestsPerYear: 2 }, req('2027-01-04', '2027-01-06', 3), others)).toHaveLength(0);
  });
  it('CL at most 2 days a month', () => {
    const cl = { ...req('2026-11-20', '2026-11-20', 1), leaveTypeId: 'CL', leaveTypeName: 'Casual Leave' };
    expect(checkPolicyLimits({ maxDaysPerMonth: 2 }, cl, [{ leaveTypeId: 'CL', startDate: '2026-11-03', endDate: '2026-11-03', totalDays: 1 }])).toHaveLength(0);
    expect(checkPolicyLimits({ maxDaysPerMonth: 2 }, cl, [{ leaveTypeId: 'CL', startDate: '2026-11-03', endDate: '2026-11-04', totalDays: 2 }])).toHaveLength(1);
  });
  it('no other leave type in the same month, whichever is applied second', () => {
    const others = [{ leaveTypeId: 'SL', startDate: '2026-11-10', endDate: '2026-11-10', totalDays: 1 }];
    expect(checkPolicyLimits({ noOtherLeaveSameMonth: true }, req('2026-11-20', '2026-11-24', 5), others)).toHaveLength(1);
    expect(checkPolicyLimits({}, req('2026-11-20', '2026-11-24', 5), others, new Set(['SL']))).toHaveLength(1);
    expect(checkPolicyLimits({ noOtherLeaveSameMonth: true }, req('2026-12-07', '2026-12-09', 3), others)).toHaveLength(0);
  });
});

describe('credit on confirmation', () => {
  const pl = { applicableDepartments: [], applicableEmployeeTypes: [], applicableGenders: [], minServiceMonths: 0, maxServiceMonths: null, rules: { creditOnConfirmation: true } };
  const emp = { departmentId: null, employeeType: 'permanent', joiningDate: new Date('2026-08-01'), gender: null };
  it('nothing while on probation, credited once confirmed', () => {
    expect(isEligible(pl, { ...emp, employmentStatus: 'PROBATION', confirmationDate: null })).toBe(false);
    expect(isEligible(pl, { ...emp, employmentStatus: 'CONFIRMED', confirmationDate: '2027-01-31' })).toBe(true);
  });
});

describe('carry-forward expiry', () => {
  it('April + 2.5 months can be used up to 15 June', () => {
    expect(computeCarriedInExpiryFrom('2027-04-01', 2.5)).toBe('2027-06-16');
    expect(computeCarriedInExpiryFrom('2027-04-01', 3)).toBe('2027-07-01');
  });
});

describe('the two options', () => {
  it('max requests counted in the leave year (April-March) instead of the calendar year', () => {
    const others = [{ leaveTypeId: 'PL', startDate: '2026-05-04', endDate: '2026-05-08', totalDays: 5 }, { leaveTypeId: 'PL', startDate: '2026-12-07', endDate: '2026-12-09', totalDays: 3 }];
    const fy = { keyOf: (d: string) => (Number(d.slice(5, 7)) >= 4 ? Number(d.slice(0, 4)) : Number(d.slice(0, 4)) - 1), label: (k: number) => `${k}-${String(k + 1).slice(2)}` };
    // February 2027 is still in leave year 2026-27, where two are already taken.
    expect(checkPolicyLimits({ maxRequestsPerYear: 2, requestsYearBasis: 'LEAVE_YEAR' }, req('2027-02-01', '2027-02-03', 3), others, new Set(), fy)).toHaveLength(1);
    // Calendar year: February 2027 is a new year.
    expect(checkPolicyLimits({ maxRequestsPerYear: 2 }, req('2027-02-01', '2027-02-03', 3), others, new Set(), fy)).toHaveLength(0);
  });
  it('half-month proration: joined 15 June in an April-March year = 9.5 months', async () => {
    const { computeUpfrontCreditInYear } = jest.requireActual('../leave-balances/leave-balance-math');
    const bounds = { start: '2026-04-01', end: '2027-03-31', months: 12 };
    const cl = { allocationType: 'FIXED_ANNUAL', annualQuota: 6, prorateOnJoining: true, rules: { prorateHalfMonths: true } };
    expect(computeUpfrontCreditInYear(cl, '2026-06-15', bounds)).toBe(4.75);
    expect(computeUpfrontCreditInYear(cl, '2026-08-01', bounds)).toBe(4);
    expect(computeUpfrontCreditInYear(cl, '2026-06-20', bounds)).toBe(4.5);
    expect(computeUpfrontCreditInYear({ ...cl, rules: {} }, '2026-06-15', bounds)).toBe(5);
  });
});

describe('leave by location or grade', () => {
  const lt = { applicableDepartments: [], applicableEmployeeTypes: [], applicableGenders: [], minServiceMonths: 0, maxServiceMonths: null, applicableWorkLocations: ['loc-mumbai'], applicableGrades: ['L3'] };
  const base = { departmentId: 'd1', employeeType: 'permanent', joiningDate: new Date('2024-01-01'), gender: null };
  it('needs the location (own, else the department\'s) and the grade', () => {
    expect(isEligible(lt, { ...base, workLocationId: 'loc-mumbai', gradeLevel: 'L3' })).toBe(true);
    expect(isEligible(lt, { ...base, workLocationId: null, department: { workLocationId: 'loc-mumbai' }, gradeLevel: 'L3' })).toBe(true);
    expect(isEligible(lt, { ...base, workLocationId: 'loc-pune', gradeLevel: 'L3' })).toBe(false);
    expect(isEligible(lt, { ...base, workLocationId: 'loc-mumbai', gradeLevel: 'L1' })).toBe(false);
  });
});
