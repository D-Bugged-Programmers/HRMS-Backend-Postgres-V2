import { historyLines, historyRowProblem, historyValues, previousHistoryValues } from './payroll-history';
import { PayrollHistoryService } from './payroll-history.service';
import type { PayrollHistoryRowDto } from './dto/payroll-history.dto';

const row = (over: Partial<PayrollHistoryRowDto> = {}): PayrollHistoryRowDto => ({
  employeeCode: 'E0001', workingDays: 30, lopDays: 0, arrearDays: 0,
  basic: 10000, hra: 4000, otherAllowance: 1000, basicArrear: 0, hraArrear: 0, otherArrear: 0, overtime: 500, arrears: 0, totalGross: 15500,
  loan: 1000, pf: 1200, pt: 200, esic: 117, lwf: 0, tds: 0, totalDeduction: 2517, netPay: 12983,
  ...over,
});
const rates = { pfEmployeeRate: 12, pfEmployerRate: 12, esiEmployeeRate: 0.75, esiEmployerRate: 3.25 };

describe('past salary sheet row', () => {
  it('keeps the sheet amounts and works out the employer shares', () => {
    const out = historyLines(row(), rates, 30);
    expect(out.earnings.map((l) => [l.code, l.amount])).toEqual([['BASIC', 10000], ['HRA', 4000], ['OTHER_ALLOWANCE', 1000], ['OVERTIME_PAY', 500]]);
    expect(out.deductions.map((l) => l.code)).toEqual(['LOAN_EMI', 'PF', 'PT', 'ESI']);
    expect(out.netPay).toBe(12983);
    expect(out.employerContributions[0]).toMatchObject({ code: 'PF_EMPLOYER', amount: 1200, wages: 10000, breakup: { eps: 833, epf: 367 } });
    expect(out.employerContributions[1]).toMatchObject({ code: 'ESI_EMPLOYER', wages: 15500, amount: 504 });
  });

  it('puts all employer PF into EPF from age 58', () => {
    expect(historyLines(row(), rates, 58).employerContributions[0].breakup).toEqual({ eps: 0, epf: 1200 });
  });

  it('refuses totals that do not add up', () => {
    expect(historyRowProblem(row(), 30)).toBeNull();
    // A month with nothing paid (absent throughout) is still taken.
    const nothing = Object.fromEntries(Object.entries(row()).map(([k, v]) => [k, typeof v === 'number' ? 0 : v]));
    expect(historyRowProblem(nothing as ReturnType<typeof row>, 30)).toBeNull();
    expect(historyRowProblem(row({ totalGross: 16000 }), 30)).toContain('Total Gross');
    expect(historyRowProblem(row({ totalDeduction: 3000 }), 30)).toContain('Total Deduction');
    expect(historyRowProblem(row({ netPay: 1 }), 30)).toContain('Net Pay');
    expect(historyRowProblem(row({ workingDays: 31 }), 30)).toContain('Working days');
  });
});

describe('past payroll upload', () => {
  const setup = (existing: object[] = [], opening: object[] = []) => {
    const create = jest.fn();
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      organization: { findFirst: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', name: 'A', employeeId: 'E0001', joiningDate: new Date('2020-01-01'), personalData: {} }]) },
      salaryComponent: { findMany: jest.fn().mockResolvedValue([]) },
      payrollRun: { findMany: jest.fn().mockResolvedValue(existing), create, updateMany },
      employeeOpeningBalance: { findMany: jest.fn().mockResolvedValue(opening) },
      department: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn().mockResolvedValue('PS-1'),
    };
    const settings = { getOrCreate: jest.fn().mockResolvedValue({ ...rates, financialYearStartMonth: 4 }) };
    const service = new PayrollHistoryService(prisma as never, settings as never, { log: jest.fn() } as never);
    const run = (dryRun: boolean, month = 4, year = 2025) =>
      service.importRows({ rows: [row()], dryRun }, month, year, { id: 'admin' } as never, 'org');
    return { run, create, updateMany };
  };
  const existingRun = (over: object) => ({ id: 'r1', employeeId: 'u1', status: 'CALCULATED', isFinalSettlement: false, importedAt: null, heldAt: null, payslipNumber: 'PS-0', ...over });

  it('saves nothing on a check', async () => {
    const { run, create } = setup();
    await expect(run(true)).resolves.toMatchObject({ ok: 1, imported: 0, failed: 0 });
    expect(create).not.toHaveBeenCalled();
  });

  it('saves a calculated, unpublished payslip that is verified, approved, locked and paid like any other', async () => {
    const { run, create } = setup();
    await run(false);
    const data = create.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'CALCULATED', netPay: 12983, financialYear: '2025-26', publishedAt: null, organizationId: 'org' });
    expect(data.importedAt).toBeInstanceOf(Date);
    expect(data.lockEffectsAppliedAt).toBeNull();
    expect(data.lockedAt).toBeNull();
    expect(data.paidById).toBeNull();
  });

  it('never overwrites a locked or paid payslip it did not upload', async () => {
    const { run, updateMany } = setup([existingRun({ status: 'PAID' })]);
    const res = await run(false);
    expect(res.rows[0]).toMatchObject({ status: 'ERROR', message: 'Payroll for this month is already paid.' });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('replaces a calculated run or an earlier upload', async () => {
    for (const over of [{}, { importedAt: new Date() }, { status: 'PAID', importedAt: new Date() }]) {
      const { run, updateMany, create } = setup([existingRun(over)]);
      await run(false);
      expect(updateMany).toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  });

  it('refuses a month already in Opening Balances', async () => {
    const { run } = setup([], [{ employeeId: 'u1', monthsCovered: 1 }]);
    expect((await run(true)).rows[0].message).toContain('Opening Balances');
  });

  it('refuses a month that has not ended', async () => {
    const { run } = setup();
    await expect(run(true, 12, 2099)).rejects.toThrow('Only a month that has ended');
  });
});

describe('past payroll preview values', () => {
  it('lists every sheet amount and reads the same fields off the payroll it would replace', () => {
    const values = historyValues(row());
    expect(values).toMatchObject({ basic: 10000, hra: 4000, pf: 1200, esic: 117, totalGross: 15500, netPay: 12983, workingDays: 30 });
    const previous = previousHistoryValues({
      earnings: [{ code: 'BASIC', amount: 9000 }, { code: 'HRA', amount: 4000 }],
      deductions: [{ code: 'PF', amount: 1080 }],
      attendanceSummary: { payableDays: 28, lopDays: 2, arrearDays: 0 },
      grossSalary: 13000, totalDeductions: 1080, netPay: 11920,
    });
    expect(previous).toMatchObject({ basic: 9000, hra: 4000, otherAllowance: 0, pf: 1080, esic: 0, workingDays: 28, lopDays: 2, totalGross: 13000, netPay: 11920 });
  });
});
