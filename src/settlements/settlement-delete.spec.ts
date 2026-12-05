import { SettlementsService, assertConfirmedEmployee } from './settlements.service';

describe('deleting a recorded settlement', () => {
  const settlement = (over: Record<string, unknown> = {}) => ({
    id: 's1', status: 'PAID', employeeId: 'e1', payrollRunId: 'run1', loanBalanceRecovered: 0,
    closedLoans: [{ id: 'l1', outstandingBalance: 500 }], leaveEncashmentDetail: [], ...over,
  });
  const build = (row: ReturnType<typeof settlement>) => {
    const done: string[] = [];
    const op = (name: string) => async () => { done.push(name); return { count: 1 }; };
    const tx = {
      offboardingCase: { updateMany: op('unlink') },
      settlement: { deleteMany: op('settlement') },
      reimbursement: { updateMany: op('claims') },
      payrollRun: { deleteMany: op('run') },
      loan: { updateMany: op('loan') },
    };
    const service = Object.create(SettlementsService.prototype);
    service.scopedPrisma = {
      settlement: { findFirst: async () => row },
      payrollRun: { findFirst: async () => ({ id: 'run1' }) },
      user: { findFirst: async () => ({ employeeId: 'DP-1' }) },
      offboardingCase: { findFirst: async () => null },
      $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    };
    service.auditLogService = { log: async () => done.push('audit') };
    const run = (code = 'dp-1', actor = 'admin') =>
      service.deleteRecorded('s1', { reason: 'entered by mistake', confirmEmployeeId: code }, { id: actor }, 'org');
    return { done, run };
  };

  it('removes a paid settlement, gives back claims and loans, and keeps a copy in the audit log', async () => {
    const { done, run } = build(settlement());
    await run();
    expect(done).toEqual(['unlink', 'settlement', 'claims', 'run', 'loan', 'audit']);
  });

  it('needs the right employee ID and is never for your own settlement', async () => {
    const wrong = build(settlement());
    await expect(wrong.run('DP-2')).rejects.toThrow('does not match');
    await expect(wrong.run('DP-1', 'e1')).rejects.toThrow('your own');
    expect(wrong.done).toEqual([]);
    expect(() => assertConfirmedEmployee('', undefined)).toThrow();
  });

  it('refuses one whose loans cannot be reopened', async () => {
    const { run } = build(settlement({ closedLoans: null, loanBalanceRecovered: 100 }));
    await expect(run()).rejects.toThrow('contact support');
  });
});
