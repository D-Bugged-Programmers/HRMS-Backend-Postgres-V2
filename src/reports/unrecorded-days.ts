// Purpose: the days with no attendance record that the Attendance page still shows (Absent, Holiday, Weekly Off, On
// Leave), taken from the page's own list so the reports and the screen agree.
// It works 31 days at a time; a range over a year is left as stored.
import type { User } from '@prisma/client';
import type { AttendanceService } from '../attendance/attendance.service';
import type { QueryAttendanceDto } from '../attendance/dto/query-attendance.dto';
import { enumerateDateStrings } from '../attendance/attendance-shift-config';
import { REPORT_ROW_LIMIT } from './report-limits';

export async function unrecordedDays(
  attendance: AttendanceService | undefined,
  query: { from: string; to: string; department?: string; status?: QueryAttendanceDto['status'] },
  actor: Omit<User, 'password'>,
  organizationId: string,
) {
  const days = enumerateDateStrings(query.from, query.to);
  const found: Awaited<ReturnType<AttendanceService['list']>>['data'] = [];
  if (!attendance || days.length > 366) return found;
  for (let i = 0; i < days.length; i += 31) {
    const window = days.slice(i, i + 31);
    const page = await attendance.list(
      { from: window[0], to: window[window.length - 1], department: query.department, status: query.status, page: 1, limit: REPORT_ROW_LIMIT + 1 },
      actor,
      organizationId,
    );
    found.push(...page.data.filter((r) => r.id.startsWith('synthetic:')));
  }
  return found;
}
