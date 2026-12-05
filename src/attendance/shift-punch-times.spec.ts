import { AttendanceService } from './attendance.service';

describe('manual punch from shift timings', () => {
  const times = (config: Record<string, unknown>, halfDay = false) => {
    const service = Object.create(AttendanceService.prototype);
    service.resolveEmployeeShiftConfig = async () => ({ timezone: 'Asia/Kolkata', ...config });
    return service.shiftPunchTimes('e1', '2026-09-30', halfDay, 'org');
  };
  const day = { shiftStartTime: '09:00', shiftEndTime: '18:00', crossesMidnight: false };

  it('uses the shift start and end', async () => {
    expect(await times(day)).toEqual({
      punchTime: '2026-09-30T03:30:00.000Z',
      outPunchTime: '2026-09-30T12:30:00.000Z',
    });
  });

  it('a half day ends at the middle of the shift', async () => {
    expect((await times(day, true)).outPunchTime).toBe('2026-09-30T08:00:00.000Z');
  });

  it('a night shift ends on the next date', async () => {
    expect(await times({ shiftStartTime: '22:00', shiftEndTime: '06:00', crossesMidnight: true })).toEqual({
      punchTime: '2026-09-30T16:30:00.000Z',
      outPunchTime: '2026-10-01T00:30:00.000Z',
    });
  });

  it('refuses flexible hours', async () => {
    await expect(times({ ...day, flexible: true })).rejects.toThrow('flexible hours');
  });
});
