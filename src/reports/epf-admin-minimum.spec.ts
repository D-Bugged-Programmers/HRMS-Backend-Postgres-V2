import { epfAdminTopUp } from './epf-admin-minimum';

const member = (pf: number, admin: number) => ({
  deductions: [{ code: 'PF', amount: pf }],
  employerContributions: [{ code: 'EPF_ADMIN_EMPLOYER', amount: admin }],
});
const on = { enabled: true, adminRate: 0.5 };

describe('EPF administration charge minimum', () => {
  it('tops a small month up to Rs 500', () => {
    expect(epfAdminTopUp([member(1800, 75), member(1800, 75), member(1800, 75), member(1800, 75)], on)).toBe(200);
  });
  it('adds nothing once the charges reach Rs 500', () => {
    expect(epfAdminTopUp([member(1800, 300), member(1800, 300)], on)).toBe(0);
  });
  it('is Rs 75 when PF is on and nobody contributed', () => {
    expect(epfAdminTopUp([member(0, 0)], on)).toBe(75);
    expect(epfAdminTopUp([{ deductions: [], employerContributions: [] }], on)).toBe(75);
  });
  it('is nothing without payroll, with PF off, or at a 0% rate', () => {
    expect(epfAdminTopUp([], on)).toBe(0);
    expect(epfAdminTopUp([{ deductions: [], employerContributions: [] }], { enabled: false, adminRate: 0.5 })).toBe(0);
    expect(epfAdminTopUp([member(1800, 0)], { enabled: true, adminRate: 0 })).toBe(0);
  });
});
