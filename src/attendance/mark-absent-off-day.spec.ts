import { AttendanceService } from './attendance.service';

// 04-10-2026 is a Sunday, the weekly off below.
const mark = async (existing: Record<string, unknown> | null) => {
  const writes: any[] = [];
  const service = Object.create(AttendanceService.prototype);
  service.scopedPrisma = {
    user: { findFirst: async () => ({ id: 'e1', isActive: true, role: 'ADMIN', joiningDate: new Date('2020-01-01'), exitDate: null }) },
    attendance: { findFirst: async () => existing, updateMany: async ({ data }: any) => writes.push(data) },
    holiday: { findFirst: async () => null },
    leave: { findFirst: async () => null },
    payrollRun: { findFirst: async () => null, findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    punch: { updateMany: async () => ({ count: 2 }) },
    overtimeRecord: { deleteMany: async () => ({ count: 1 }) },
  };
  service.getOrgTimezone = async () => 'Asia/Kolkata';
  service.manualPunchWindowStart = async () => null;
  service.resolveEmployeeShiftConfig = async () => ({ weeklyOffs: [0], shiftStartTime: '09:00', shiftEndTime: '18:00', crossesMidnight: false, timezone: 'Asia/Kolkata' });
  service.recalculateAttendanceForDay = async () => ({ id: 'a1' });
  service.auditLogService = { log: async () => undefined };
  await service.markAbsent('e1', '2026-10-04', 'Not at work', 'org', 'admin');
  return writes;
};

describe('marking a weekly off Absent', () => {
  it('clears the work recorded on it and leaves it a weekly off', async () => {
    const writes = await mark({ id: 'a1', status: 'HALF_DAY', inTime: new Date(), outTime: new Date() });
    expect(writes[0]).toMatchObject({ status: 'WEEKLY_OFF', inTime: null, outTime: null, workDurationMinutes: 0, absentReason: null });
  });

  it('leaves a day off with nothing recorded alone', async () => {
    await expect(mark(null)).rejects.toThrow('weekly off');
  });
});
