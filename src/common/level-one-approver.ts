// Purpose: Whether a two-level leave request still has to wait for a manager's level-1 sign-off. One rule for leave and
// event leave requests.
import { Role } from '@prisma/client';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { managerIdsOf } from './managers';

const REPORTING = { role: true, isActive: true, reportingManagerId: true, additionalReportingManagerIds: true } as const;

/**
 * True when someone else has to give level-1 approval first: an active MANAGER in the applicant's reporting line, who is
 * the only kind of manager allowed to act on the request (see reviewerScope). A Manager who merely shares the
 * department does not count. Never true when the person approving is the applicant's own reporting manager (e.g. the HR
 * Admin), nor for an HR or Admin applicant, who go straight to final approval.
 */
export async function levelOneApproverExists(
  prisma: ExtendedPrismaClient,
  organizationId: string,
  applicantId: string,
  approverId?: string,
): Promise<boolean> {
  const applicant = await prisma.user.findFirst({ where: { id: applicantId, organizationId }, select: REPORTING });
  if (!applicant || applicant.role === Role.ADMIN || applicant.role === Role.HR) return false;
  let next = managerIdsOf(applicant);
  if (approverId && next.includes(approverId)) return false;
  const seen = new Set([applicantId]);
  while (next.length > 0) {
    const ids = next.filter((id) => !seen.has(id));
    if (ids.length === 0) break;
    ids.forEach((id) => seen.add(id));
    const managers = await prisma.user.findMany({ where: { organizationId, id: { in: ids } }, select: REPORTING });
    if (managers.some((m) => m.isActive && m.role === Role.MANAGER)) return true;
    next = managers.flatMap((m) => managerIdsOf(m));
  }
  return false;
}
