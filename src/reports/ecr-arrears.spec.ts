import { EcrService } from './ecr.service';

describe('PF arrears statement', () => {
  const run = (over: object) => ({
    employeeId: 'e1',
    earnings: [{ code: 'ARREARS', amount: 3000 }],
    deductions: [{ code: 'PF_ARREAR', amount: 360 }],
    employerContributions: [{ code: 'PF_EMPLOYER_ARREAR', amount: 360 }],
    arrearsDetail: [{ month: 9, year: 2026, amount: 3000, pf: 360, pfEmployer: 360, pfCharges: 0 }],
    ...over,
  });
  const service = (runs: object[]) =>
    new EcrService(
      {
        payrollRun: { findMany: async () => runs },
        user: { findMany: async () => [{ id: 'e1', name: 'A', personalData: { uanNumber: '100200300400' } }] },
      } as never,
      { companyScope: async () => ({ runWhere: {} }) } as never,
    );

  it('lists each original month', async () => {
    expect(await service([run({})]).arrears(11, 2026, 'o')).toEqual([
      { uan: '100200300400', name: 'A', forMonth: '09-2026', arrears: 3000, employeePf: 360, employerPf: 360, charges: 0 },
    ]);
  });

  it('falls back to the payslip lines when the saved months do not add up to them', async () => {
    const rows = await service([run({ arrearsDetail: null })]).arrears(11, 2026, 'o');
    expect(rows).toEqual([expect.objectContaining({ forMonth: '', employeePf: 360, employerPf: 360 })]);
  });
});
