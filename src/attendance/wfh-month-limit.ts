// Purpose: the company's monthly Work From Home limit (Organization Settings > Policies) on requests waiting for approval.
// The limit is advice, not a rule: each waiting day is told which WFH day of its month it would be (days already approved
// in that month, then the employee's waiting days in date order) and the limit, so a screen can say "5th WFH day this
// month, limit is 4". No limit set = rows come back unchanged. Used by the web approvals page and the mobile Approvals list.
import { AttendanceStatus, Prisma, WfhApprovalStatus, WorkArrangement } from '@prisma/client';
import { wfhDaysPerMonthOf } from '../organizations/org-wfh-policy';

export interface WfhMonthLimit { allowed: number; ordinal: number; over: boolean }

export async function withWfhMonthLimit<T extends { employeeId: string; date: string }>(
  db: Pick<Prisma.TransactionClient, 'organization' | 'attendance'>, organizationId: string, rows: T[]): Promise<(T & { wfhMonthLimit?: WfhMonthLimit })[]> {
  if (rows.length === 0) return rows;
  const org = await db.organization.findFirst({ where: { id: organizationId }, select: { policies: true } });
  const limit = wfhDaysPerMonthOf((org?.policies as { wfhDaysPerMonth?: unknown } | null)?.wfhDaysPerMonth);
  if (limit === null) return rows;
  const months = [...new Set(rows.map((r) => r.date.slice(0, 7)))].sort();
  const approved = await db.attendance.findMany({
    where: {
      organizationId,
      employeeId: { in: [...new Set(rows.map((r) => r.employeeId))] },
      workArrangement: WorkArrangement.WFH,
      workArrangementStatus: WfhApprovalStatus.APPROVED,
      status: { not: AttendanceStatus.ON_LEAVE },
      date: { gte: `${months[0]}-01`, lte: `${months[months.length - 1]}-31` },
    },
    select: { employeeId: true, date: true },
  });
  const used = new Map<string, number>();
  for (const a of approved) {
    const k = `${a.employeeId}|${a.date.slice(0, 7)}`;
    used.set(k, (used.get(k) ?? 0) + 1);
  }
  const waiting = new Map<string, string[]>();
  for (const r of rows) {
    const k = `${r.employeeId}|${r.date.slice(0, 7)}`;
    waiting.set(k, [...(waiting.get(k) ?? []), r.date].sort());
  }
  return rows.map((r) => {
    const k = `${r.employeeId}|${r.date.slice(0, 7)}`;
    const ordinal = (used.get(k) ?? 0) + (waiting.get(k)!.indexOf(r.date) + 1);
    return { ...r, wfhMonthLimit: { allowed: limit, ordinal, over: ordinal > limit } };
  });
}

// The approver's warning for one request (its days, each carrying wfhMonthLimit), or null when it stays within the limit:
// "This is the 5th WFH day this month, limit is 4", or for a multi-day request "2 of 3 days go past the limit (...)".
export function wfhLimitNote(rows: { wfhMonthLimit?: WfhMonthLimit }[]): string | null {
  const over = rows.filter((r) => r.wfhMonthLimit?.over);
  if (over.length === 0) return null;
  const last = over[over.length - 1].wfhMonthLimit!;
  const n = last.ordinal;
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] || 'th';
  return over.length > 1 && rows.length > 1
    ? `${over.length} of ${rows.length} days go past the limit (up to the ${n}${suffix} WFH day this month, limit is ${last.allowed})`
    : `This is the ${n}${suffix} WFH day this month, limit is ${last.allowed}`;
}
