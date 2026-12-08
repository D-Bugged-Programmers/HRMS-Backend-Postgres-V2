// Purpose: which days an attendance import may not change: regularized days stay. Everything else takes the file's
//   times, including approved leave (the caller removes it) and days with biometric or mobile punches.
// Responsibilities: says why a row is skipped (shown to whoever ran the import), and recognises a half-day leave's stamp.
// Important: pure. A half day of leave stays when the file's times make less than a full day, and those times are kept
//   under it (see the caller).
import { AttendanceSource, AttendanceStatus } from '@prisma/client';

export interface ImportExistingDay {
  status: AttendanceStatus;
  source: AttendanceSource;
  inTime: Date | null;
  regularization?: unknown;
  leaveOverriddenSource?: AttendanceSource | null;
}

export const isHalfLeaveStamp = (d: ImportExistingDay | null): boolean =>
  !!d &&
  d.status === AttendanceStatus.HALF_DAY &&
  d.source === AttendanceSource.SYSTEM;

export function importSkipReason(
  existing: ImportExistingDay | null,
  hasApprovedLeave: boolean,
): string | null {
  if (!existing) return null;
  const regularization = (existing.regularization as { status?: string } | null)
    ?.status;
  if (existing.source === AttendanceSource.REGULARIZED || regularization === 'approved') {
    return 'Already regularized';
  }
  if (regularization === 'pending') return 'A regularization request is waiting';
  // A leave day with no request behind it cannot be given back to a balance, so it stays.
  if (existing.status === AttendanceStatus.ON_LEAVE && !hasApprovedLeave) return 'On leave';
  return null;
}
