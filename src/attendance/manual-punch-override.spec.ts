import { AttendanceService } from './attendance.service';

describe('manual punch over an existing day', () => {
  it('sets the earlier punches aside, keeping the two just entered', async () => {
    const service = Object.create(AttendanceService.prototype);
    let created = 0;
    let setAside: { where: any; data: any } | undefined;
    service.scopedPrisma = {
      user: { findFirst: async () => ({ id: 'e1', isActive: true, role: 'ADMIN', joiningDate: new Date('2020-01-01'), exitDate: null }) },
      payrollRun: { findFirst: async () => null, findMany: async () => [], updateMany: async () => ({ count: 0 }) },
      punch: {
        findMany: async () => [],
        create: async ({ data }: any) => ({ id: `new${++created}`, ...data }),
        updateMany: async (args: any) => {
          setAside = args;
          return { count: 2 };
        },
      },
      attendance: { updateMany: async () => ({ count: 0 }) },
      leave: { findMany: async () => [] },
    };
    service.resolveEmployeeShiftConfig = async () => ({ shiftStartTime: '09:00', shiftEndTime: '18:00', crossesMidnight: false, timezone: 'Asia/Kolkata' });
    service.manualPunchWindowStart = async () => null;
    service.recalculateAttendanceForDay = async () => ({ id: 'a1' });
    const logged: any[] = [];
    service.auditLogService = { log: async (entry: unknown) => logged.push(entry) };

    await service.manualPunch(
      { employeeId: 'e1', punchTime: '2026-09-30T03:30:00.000Z', outPunchTime: '2026-09-30T12:30:00.000Z' },
      'org',
      'admin',
    );

    expect(setAside?.where).toMatchObject({ employeeId: 'e1', organizationId: 'org', replacedAt: null, id: { notIn: ['new1', 'new2'] } });
    expect(setAside?.data.replacedAt).toBeInstanceOf(Date);
    expect(logged[0].details.replacedPunches).toBe(2);
  });

  it('writes nothing when the day already holds the same In and Out', async () => {
    const service = Object.create(AttendanceService.prototype);
    const at = (iso: string) => ({ id: iso, punchTime: new Date(iso), halfDay: false, location: null });
    service.scopedPrisma = {
      user: { findFirst: async () => ({ id: 'e1', isActive: true, role: 'ADMIN', joiningDate: new Date('2020-01-01'), exitDate: null }) },
      payrollRun: { findFirst: async () => null, findMany: async () => [] },
      punch: { findMany: async () => [at('2026-09-30T03:30:00.000Z'), at('2026-09-30T12:30:00.000Z')] },
    };
    service.resolveEmployeeShiftConfig = async () => ({ shiftStartTime: '09:00', shiftEndTime: '18:00', crossesMidnight: false, timezone: 'Asia/Kolkata' });
    service.manualPunchWindowStart = async () => null;
    service.currentAttendanceForDay = async () => ({ id: 'a1' });

    const result = await service.manualPunch(
      { employeeId: 'e1', punchTime: '2026-09-30T03:30:00.000Z', outPunchTime: '2026-09-30T12:30:00.000Z' },
      'org',
      'admin',
    );

    expect(result).toMatchObject({ unchanged: true });
  });
});
