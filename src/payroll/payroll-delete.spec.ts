import { PayrollService } from './payroll.service';

describe('deleting an approved payroll', () => {
  const run = { id: 'r1', employeeId: 'e1', status: 'APPROVED', month: 11, year: 2026, runSequence: 0, isFinalSettlement: false, employee: { name: 'A' } };
  const setup = () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const log = jest.fn();
    const self = {
      scopedPrisma: { payrollRun: { findFirst: jest.fn().mockResolvedValue(run), findMany: jest.fn().mockResolvedValue([run]), count: jest.fn().mockResolvedValue(0), deleteMany } },
      auditLogService: { log },
    };
    return { self: self as unknown as PayrollService, deleteMany, log };
  };
  const admin = { id: 'a1', role: 'ADMIN' as const };

  it('is refused without a remark, one run or the whole month', async () => {
    const { self, deleteMany } = setup();
    await expect(PayrollService.prototype.removeRun.call(self, 'r1', admin, 'o1', '  ')).rejects.toThrow(/remark/);
    await expect(PayrollService.prototype.removeMonthRuns.call(self, 11, 2026, admin, 'o1')).rejects.toThrow(/remark/);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('records the remark in the audit log', async () => {
    const { self, log } = setup();
    await PayrollService.prototype.removeRun.call(self, 'r1', admin, 'o1', ' Wrong attendance ');
    expect(log.mock.calls[0][0].details.remark).toBe('Wrong attendance');
  });
});
