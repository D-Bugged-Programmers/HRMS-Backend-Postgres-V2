import { OffboardingService } from './offboarding.service';

describe('deleting a completed exit', () => {
  it('removes the case and settlement and puts the employee back in service', async () => {
    const writes: Record<string, any> = {};
    const op = (name: string) => async (args: any) => {
      writes[name] = args;
      return { count: 1 };
    };
    const tx = {
      offboardingCase: { deleteMany: op('case'), findFirst: async () => null },
      user: { findFirst: async () => ({ employmentStatus: 'RELEASED' }), updateMany: op('user') },
      employmentStatusHistory: { create: op('history') },
      resignation: { updateMany: op('resignation') },
    };
    const service = Object.create(OffboardingService.prototype);
    service.findCase = async () => ({
      id: 'c1', employeeId: 'e1', status: 'COMPLETED', settlementId: 's1', previousEmploymentStatus: 'CONFIRMED',
      lastWorkingDay: '2026-09-30', employee: { employeeId: 'DP-1' },
    });
    service.scopedPrisma = { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) };
    service.settlementsService = {
      prepareDelete: async () => ({ settlement: { id: 's1' }, payrollRun: null }),
      deleteInTx: op('settlement'),
    };
    service.markPayrollStale = async () => {};
    service.discardOrphanDrafts = async () => 0;
    service.auditLogService = { log: op('audit') };

    await service.deleteCase('c1', { reason: 'entered by mistake', confirmEmployeeId: 'DP-1' }, { id: 'admin' }, 'org');

    expect(writes.settlement).toBeDefined();
    expect(writes.case.where).toEqual({ id: 'c1', organizationId: 'org' });
    expect(writes.user.data).toEqual({ exitDate: null, isActive: true, employmentStatus: 'CONFIRMED' });
    expect(writes.audit.action).toBe('OFFBOARDING_DELETED');
  });
});
