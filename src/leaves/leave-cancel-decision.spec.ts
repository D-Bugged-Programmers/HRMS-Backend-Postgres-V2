// A cancellation request is decided once: the leave is cancelled only while its request is still waiting, a decline
// changes nothing else, and a second decision is refused without a second cancellation, record or notice.
import { ConflictException } from '@nestjs/common';

jest.mock('../common/dept-scope', () => ({
  ...jest.requireActual('../common/dept-scope'),
  assertManagerScopeOrDelegate: jest.fn().mockResolvedValue(undefined),
}));

import { LeavesService } from './leaves.service';

const waiting = { id: 'L1', employeeId: 'E1', status: 'APPROVED', cancelRequestedAt: new Date(), cancelRequestReason: 'Plans changed', startDate: '2026-12-10', endDate: '2026-12-11' };

function build(declineCount: number) {
  const svc: any = Object.create(LeavesService.prototype);
  svc.findByIdOrThrow = jest.fn().mockResolvedValue(waiting);
  svc.assertLeaveNotFrozen = jest.fn().mockResolvedValue(undefined);
  svc.performCancel = jest.fn().mockResolvedValue({ id: 'L1', status: 'CANCELLED' });
  svc.notifyCancelDecision = jest.fn().mockResolvedValue(undefined);
  svc.scopedPrisma = { leave: { updateMany: jest.fn().mockResolvedValue({ count: declineCount }) } };
  svc.auditLogService = { log: jest.fn().mockResolvedValue(undefined) };
  return svc;
}
const actor: any = { id: 'M1', role: 'MANAGER' };

describe('decideCancelRequest', () => {
  it('approving cancels only that leave, and only while its request is waiting', async () => {
    const svc = build(1);
    await svc.decideCancelRequest('L1', { decision: 'APPROVED' }, actor, 'org');
    expect(svc.performCancel).toHaveBeenCalledTimes(1);
    const args = svc.performCancel.mock.calls[0];
    expect(args[0]).toBe('L1');
    expect(args[6]).toBe(true); // fromRequest
    expect(svc.notifyCancelDecision).toHaveBeenCalledWith(waiting, 'APPROVED', '', 'org');
  });

  it('declining leaves the leave approved: no cancellation, only the request is cleared', async () => {
    const svc = build(1);
    await svc.decideCancelRequest('L1', { decision: 'REJECTED', comments: 'Needed that week' }, actor, 'org');
    expect(svc.performCancel).not.toHaveBeenCalled();
    const call = svc.scopedPrisma.leave.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ id: 'L1', status: 'APPROVED', cancelRequestedAt: { not: null } });
    expect(call.data).toEqual({ cancelRequestedAt: null, cancelRequestDeclinedComments: 'Needed that week' });
    expect(svc.notifyCancelDecision).toHaveBeenCalledWith(waiting, 'REJECTED', 'Needed that week', 'org');
  });

  it('a decline that lost the race is refused: no audit entry, no notice', async () => {
    const svc = build(0);
    await expect(svc.decideCancelRequest('L1', { decision: 'REJECTED', comments: 'No' }, actor, 'org')).rejects.toBeInstanceOf(ConflictException);
    expect(svc.auditLogService.log).not.toHaveBeenCalled();
    expect(svc.notifyCancelDecision).not.toHaveBeenCalled();
  });

  it('refuses a leave with no waiting request', async () => {
    const svc = build(1);
    svc.findByIdOrThrow.mockResolvedValue({ ...waiting, cancelRequestedAt: null });
    await expect(svc.decideCancelRequest('L1', { decision: 'APPROVED' }, actor, 'org')).rejects.toThrow('no cancellation request');
    expect(svc.performCancel).not.toHaveBeenCalled();
  });
});

describe('performCancel from a request', () => {
  it('requires the request to still be waiting, and reports a second decision as already decided', async () => {
    const svc: any = Object.create(LeavesService.prototype);
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    svc.scopedPrisma = {
      payrollRun: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: (fn: any) => fn({ leave: { updateMany } }),
    };
    svc.releaseHold = jest.fn();
    const leave: any = { ...waiting, endDate: '2026-12-11' };
    await expect(svc.performCancel('L1', leave, actor, 'org', true, 'r', true)).rejects.toThrow('already decided');
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ id: 'L1', cancelRequestedAt: { not: null } });
    expect(svc.releaseHold).not.toHaveBeenCalled();
  });
});
