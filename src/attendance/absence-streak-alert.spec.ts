import { AttendanceService } from './attendance.service';

// Absent N working days in a row with no leave (attendance rules): HR / Admin and the manager are told once, the day
// the run reaches N. Weekly offs and holidays neither count nor break the run; any other day ends it.
type Row = Record<string, any>;
function build(rows: Row[], days: number | null) {
  const sent: Row[] = [];
  const prisma = {
    organization: {
      findFirst: async () => ({
        orgPayrollAttendancePrefs: { attendanceRules: { absenceAlertConsecutiveDays: days } },
        policies: {},
        timezone: 'Asia/Kolkata',
      }),
    },
    attendance: {
      findMany: async (a: Row) =>
        a.where.date === '2026-11-27'
          ? rows.filter((r) => r.date === '2026-11-27' && r.status === 'ABSENT').map((r) => ({ employeeId: r.employeeId }))
          : [...rows].sort((x, y) => y.date.localeCompare(x.date)),
    },
    user: {
      findFirst: async () => ({ name: 'Asha', employeeId: 'E1', reportingManagerId: 'm1' }),
      findMany: async () => [{ id: 'hr1' }, { id: 'm1' }],
    },
  };
  const service = Object.create(AttendanceService.prototype) as AttendanceService;
  Object.assign(service as unknown as Row, {
    scopedPrisma: prisma,
    notificationsService: { create: async (n: Row) => sent.push(n) },
  });
  return { service, sent };
}
const day = (date: string, status: string) => ({ employeeId: 'e1', date, status, inTime: null, outTime: null });

describe('absence streak alert', () => {
  it('Wed, Thu, Fri absent = 3 in a row: HR and the manager are told', async () => {
    const { service, sent } = build([day('2026-11-25', 'ABSENT'), day('2026-11-26', 'ABSENT'), day('2026-11-27', 'ABSENT'), day('2026-11-24', 'PRESENT')], 3);
    await service.alertAbsenceStreaks('org', '2026-11-27');
    expect(sent.map((n) => n.userId)).toEqual(['hr1', 'm1']);
    expect(sent[0].message).toMatch(/absent without leave since 25-11-2026 \(3 working days\)/);
  });
  it('a weekly off inside the run neither counts nor breaks it', async () => {
    const { service, sent } = build([day('2026-11-20', 'ABSENT'), day('2026-11-21', 'ABSENT'), day('2026-11-22', 'WEEKLY_OFF'), day('2026-11-27', 'ABSENT'), day('2026-11-26', 'WEEKLY_OFF'), day('2026-11-25', 'PRESENT')], 3);
    await service.alertAbsenceStreaks('org', '2026-11-27');
    expect(sent).toHaveLength(0); // only 1 absent day since the Present on the 25th
  });
  it('told once: a 4th absent day does not repeat it, and no rule = nothing', async () => {
    const four = [day('2026-11-24', 'ABSENT'), day('2026-11-25', 'ABSENT'), day('2026-11-26', 'ABSENT'), day('2026-11-27', 'ABSENT')];
    const a = build(four, 3);
    await a.service.alertAbsenceStreaks('org', '2026-11-27');
    expect(a.sent).toHaveLength(0);
    const b = build(four, null);
    await b.service.alertAbsenceStreaks('org', '2026-11-27');
    expect(b.sent).toHaveLength(0);
  });
});
