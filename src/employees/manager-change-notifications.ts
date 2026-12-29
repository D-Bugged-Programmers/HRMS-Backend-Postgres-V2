// Purpose: when an employee's reporting manager(s) change, the "please decide" messages follow the new line: a manager
//   who no longer looks after the person stops getting that person's open request notices, and a manager who now does is told
//   that requests are already waiting.
// Important: only unread notices that read like a request about this person are removed, and only for managers who were
//   taken off. Nothing is removed for a manager who stays. Best-effort: a failure never blocks the profile update.
import { LeaveStatus, NotificationCategory, OvertimeStatus, CompOffStatus, ReimbursementStatus } from '@prisma/client';
import { managerIdsOf, type HasManagers } from '../common/managers';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';

const REQUEST_WORDS = ['request', 'approval', 'leave', 'overtime', 'comp', 'regulari', 'reimburse', 'expense', 'cancel', 'work from home', 'wfh'];

export function managerLineChange(before: HasManagers, after: HasManagers) {
  const was = managerIdsOf(before);
  const now = managerIdsOf(after);
  return { removed: was.filter((m) => !now.includes(m)), added: now.filter((m) => !was.includes(m)) };
}

export async function moveRequestNotices(
  prisma: ExtendedPrismaClient,
  employee: { id: string; name: string },
  before: HasManagers,
  after: HasManagers,
  organizationId: string,
): Promise<void> {
  try {
    const { removed, added } = managerLineChange(before, after);
    if (removed.length > 0) {
      await prisma.notification.deleteMany({
        where: {
          organizationId,
          userId: { in: removed },
          isRead: false,
          message: { startsWith: employee.name },
          OR: REQUEST_WORDS.map((w) => ({ title: { contains: w, mode: 'insensitive' as const } })),
        },
      });
    }
    if (added.length > 0) {
      const own = { organizationId, employeeId: employee.id };
      const [leaves, overtime, compOffs, reimbursements] = await Promise.all([
        prisma.leave.count({ where: { ...own, status: LeaveStatus.PENDING } }),
        prisma.overtimeRecord.count({ where: { ...own, status: OvertimeStatus.PENDING } }),
        prisma.compOff.count({ where: { ...own, status: CompOffStatus.PENDING } }),
        prisma.reimbursement.count({ where: { ...own, status: ReimbursementStatus.PENDING } }),
      ]);
      const waiting = leaves + overtime + compOffs + reimbursements;
      const message = waiting > 0
        ? `${employee.name} now reports to you. ${waiting} request${waiting === 1 ? ' is' : 's are'} waiting for a decision - open Approvals.`
        : `${employee.name} now reports to you.`;
      await prisma.notification.createMany({
        data: added.map((userId) => ({
          organizationId,
          userId,
          title: 'New team member',
          message,
          category: NotificationCategory.GENERAL,
        })),
      });
    }
  } catch {
    // Intentionally swallowed - see above.
  }
}
