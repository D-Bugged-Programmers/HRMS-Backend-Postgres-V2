import { LeaveBalanceAdjustmentService } from './leave-balance-adjustment.service';

jest.mock('./leave-year-config', () => ({ getLeaveYearConfig: jest.fn().mockResolvedValue({}) }));
jest.mock('./leave-year', () => ({ currentLeaveYear: () => 2026 }));

describe('LeaveBalanceAdjustmentService.bulkSet', () => {
  const people = [{ id: 'u1', name: 'Asha', employeeId: 'E1', isActive: true, employeeType: 'PERMANENT', joiningDate: new Date('2020-01-01') }];
  const types = [{ id: 't1', name: 'Casual Leave', code: 'CL', allocationType: 'FIXED_ANNUAL' }];
  const actor = { id: 'hr', role: 'HR' } as any;
  const setup = (closing: number, pending = 0, typeRules: object = {}) => {
    const tx = { leaveBalance: { updateMany: jest.fn() } };
    const prisma = {
      user: { findMany: jest.fn().mockResolvedValue(people), findFirst: jest.fn().mockResolvedValue(people[0]) },
      leaveBalance: { findMany: jest.fn().mockResolvedValue([]) },
      leaveType: { findMany: jest.fn().mockResolvedValue([{ ...types[0], minServiceMonths: 0, maxServiceMonths: null, ...typeRules }]), findFirst: jest.fn().mockResolvedValue(types[0]) },
      organization: { findFirst: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }) },
      $transaction: (work: any) => work(tx),
    };
    const balances = {
      ensureBalanceRow: jest.fn().mockResolvedValue({ id: 'b1', closing, pending }),
      recalculate: jest.fn(async () => ({ closing: closing + (tx.leaveBalance.updateMany.mock.calls[0][0].data.adjusted.increment as number) })),
    };
    const audit = { log: jest.fn(), logSelfApproval: jest.fn() };
    return { tx, audit, service: new LeaveBalanceAdjustmentService(prisma as any, balances as any, audit as any) };
  };
  const line = (balance: unknown) => ({ employeeId: 'e1', leaveType: 'cl', balance });

  it('sets the balance to the number given and audits it', async () => {
    const { tx, audit, service } = setup(4);
    const res = await service.bulkSet({ rows: [line(10)] }, actor, 'org');
    expect(tx.leaveBalance.updateMany.mock.calls[0][0].data).toEqual({ adjusted: { increment: 6 } });
    expect(res).toMatchObject({ imported: 1, failed: 0 });
    expect(audit.log).toHaveBeenCalledTimes(1);
  });

  it('changes nothing on a check-only run, or when the balance is already that number', async () => {
    const check = setup(4);
    const res = await check.service.bulkSet({ rows: [line(10)], dryRun: true }, actor, 'org');
    expect(res.rows[0]).toMatchObject({ status: 'OK', message: 'Will change from 4 to 10.' });
    const same = setup(10);
    await same.service.bulkSet({ rows: [line(10)] }, actor, 'org');
    for (const run of [check, same]) {
      expect(run.tx.leaveBalance.updateMany).not.toHaveBeenCalled();
      expect(run.audit.log).not.toHaveBeenCalled();
    }
  });

  it('refuses someone the leave type does not apply to', async () => {
    const { tx, service } = setup(0, 0, { applicableEmployeeTypes: ['CONTRACT'] });
    const res = await service.bulkSet({ rows: [line(5)] }, actor, 'org');
    expect(res.rows[0]).toMatchObject({ status: 'ERROR' });
    expect(String(res.rows[0].message)).toContain('Not eligible');
    expect(tx.leaveBalance.updateMany).not.toHaveBeenCalled();
  });

  it('refuses bad lines one by one: unknown person, bad number, repeat, below pending requests', async () => {
    const { tx, service } = setup(5, 3);
    const res = await service.bulkSet({ rows: [{ ...line(1), employeeId: 'X' }, line(-1), line(''), line(2), line(8)] }, actor, 'org');
    expect(res).toMatchObject({ imported: 0, failed: 5 });
    expect(tx.leaveBalance.updateMany).not.toHaveBeenCalled();
  });
});
