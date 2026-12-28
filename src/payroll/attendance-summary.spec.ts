import {
  AttendanceSource,
  AttendanceStatus,
  OvertimeType,
} from '@prisma/client';
import {
  computeAttendanceSummary,
  payableDaysInRange,
} from './attendance-summary';

function attendanceRow(status: AttendanceStatus, isLate = false) {
  return { status, isLate };
}

describe('computeAttendanceSummary', () => {
  it('tallies attendance status counts and late marks', () => {
    const rows = [
      attendanceRow(AttendanceStatus.PRESENT),
      attendanceRow(AttendanceStatus.PRESENT, true),
      attendanceRow(AttendanceStatus.HALF_DAY),
      attendanceRow(AttendanceStatus.HOLIDAY),
      attendanceRow(AttendanceStatus.WEEKLY_OFF),
      attendanceRow(AttendanceStatus.ABSENT),
    ];
    const result = computeAttendanceSummary(rows, [], [], 4, 2026);
    expect(result.presentDays).toBe(2);
    expect(result.halfDays).toBe(1);
    expect(result.holidays).toBe(1);
    expect(result.weeklyOffs).toBe(1);
    expect(result.lateMarks).toBe(1);
    expect(result.totalDaysInMonth).toBe(30);
  });

  it('splits leave days into paid/unpaid via salaryImpactPercent', () => {
    const leaveRows = [
      {
        startDate: '2026-04-10',
        endDate: '2026-04-12',
        isHalfDay: false,
        leaveType: { isPaid: true, salaryImpactPercent: 50 },
      },
    ];
    const result = computeAttendanceSummary([], leaveRows, [], 4, 2026);
    // 3 days total, 50% salary impact -> half paid, half unpaid.
    expect(result.paidLeaveDays).toBe(1.5);
    expect(result.unpaidLeaveDays).toBe(1.5);
  });

  it('an unpaid leave type contributes entirely to unpaidLeaveDays', () => {
    const leaveRows = [
      {
        startDate: '2026-04-10',
        endDate: '2026-04-11',
        isHalfDay: false,
        leaveType: { isPaid: false, salaryImpactPercent: 100 },
      },
    ];
    const result = computeAttendanceSummary([], leaveRows, [], 4, 2026);
    expect(result.paidLeaveDays).toBe(0);
    expect(result.unpaidLeaveDays).toBe(2);
  });

  it('sums overtime hours and counts holiday/weekend work days by type', () => {
    const overtimeRows = [
      { hours: 2, type: OvertimeType.REGULAR },
      { hours: 3, type: OvertimeType.HOLIDAY },
      { hours: 4, type: OvertimeType.WEEKEND },
    ];
    const result = computeAttendanceSummary([], [], overtimeRows, 4, 2026);
    expect(result.overtimeHours).toBe(9);
    expect(result.holidayWorkDays).toBe(1);
    expect(result.weekendWorkDays).toBe(1);
  });

  it('derives payableDays, lopDays, and workingDays correctly', () => {
    const rows = Array.from({ length: 20 }, () =>
      attendanceRow(AttendanceStatus.PRESENT),
    );
    // 30-day April: 20 present, 4 weekly offs, 1 holiday, 5 absent (no
    // leave) -> payableDays = 20 + 0 + 1 + 4 = 25, lopDays = max(0, 30-25-0) = 5.
    rows.push(
      attendanceRow(AttendanceStatus.WEEKLY_OFF),
      attendanceRow(AttendanceStatus.WEEKLY_OFF),
      attendanceRow(AttendanceStatus.WEEKLY_OFF),
      attendanceRow(AttendanceStatus.WEEKLY_OFF),
      attendanceRow(AttendanceStatus.HOLIDAY),
    );
    const result = computeAttendanceSummary(rows, [], [], 4, 2026);
    expect(result.payableDays).toBe(25);
    expect(result.lopDays).toBe(5);
    expect(result.workingDays).toBe(30 - 1 - 4);
  });
});

describe('computeAttendanceSummary — weighted overtime', () => {
  it('weights each approved OT record by its rateMultiplier', () => {
    const result = computeAttendanceSummary(
      [],
      [],
      [
        { hours: 2, type: OvertimeType.REGULAR, rateMultiplier: 1.5 },
        { hours: 3, type: OvertimeType.HOLIDAY, rateMultiplier: 2 },
        { hours: 4, type: OvertimeType.NIGHT, rateMultiplier: 1.75 },
      ],
      4,
      2026,
    );
    expect(result.overtimeHours).toBe(9); // raw hours unchanged
    expect(result.overtimeWeightedHours).toBe(2 * 1.5 + 3 * 2 + 4 * 1.75);
  });

  it('a record without a multiplier counts at 1x', () => {
    const result = computeAttendanceSummary(
      [],
      [],
      [{ hours: 3, type: OvertimeType.REGULAR }],
      4,
      2026,
    );
    expect(result.overtimeWeightedHours).toBe(3);
  });

  it('weekend work compensated in days is paid by the day, not by the hour', () => {
    const result = computeAttendanceSummary(
      [],
      [],
      [
        { hours: 2, type: OvertimeType.REGULAR, rateMultiplier: 1.5 },
        {
          hours: 8,
          type: OvertimeType.WEEKEND,
          rateMultiplier: 2,
          compensationKey: 'COMP_OFF_PAY_2',
          payDays: 2,
        },
        {
          hours: 8,
          type: OvertimeType.HOLIDAY,
          rateMultiplier: 2,
          compensationKey: 'PAY_1',
          payDays: 1,
        },
      ],
      4,
      2026,
    );
    expect(result.overtimeHours).toBe(18);
    expect(result.overtimeWeightedHours).toBe(3); // only the hourly record
    expect(result.overtimeDayPayDays).toBe(3);
  });
});

describe('payableDaysInRange', () => {
  const dated = (date: string, status: AttendanceStatus) => ({
    date,
    status,
    isLate: false,
  });
  const rows = [
    dated('2026-04-01', AttendanceStatus.PRESENT),
    dated('2026-04-02', AttendanceStatus.HALF_DAY),
    dated('2026-04-05', AttendanceStatus.WEEKLY_OFF),
    dated('2026-04-14', AttendanceStatus.HOLIDAY),
    dated('2026-04-15', AttendanceStatus.ABSENT),
    dated('2026-04-16', AttendanceStatus.PRESENT),
    dated('2026-04-20', AttendanceStatus.ON_LEAVE),
  ];
  const leaves = [
    {
      startDate: '2026-04-14',
      endDate: '2026-04-17',
      isHalfDay: false,
      leaveType: { isPaid: true, salaryImpactPercent: 50 },
    },
    {
      startDate: '2026-04-20',
      endDate: '2026-04-20',
      isHalfDay: true,
      leaveType: { isPaid: true, salaryImpactPercent: 100 },
    },
    {
      startDate: '2026-04-25',
      endDate: '2026-04-26',
      isHalfDay: false,
      leaveType: { isPaid: false, salaryImpactPercent: 100 },
    },
  ];

  it('counts only the days inside the range', () => {
    // 1 present + 1 half (paid as a full day) + 1 weekly off; no leave overlaps 1-10.
    expect(payableDaysInRange(rows, leaves, '2026-04-01', '2026-04-10')).toBe(
      3,
    );
  });

  it('summed over a partition of the month equals the whole-month payableDays', () => {
    const month = computeAttendanceSummary(rows, leaves, [], 4, 2026);
    const first = payableDaysInRange(rows, leaves, '2026-04-01', '2026-04-15');
    const second = payableDaysInRange(rows, leaves, '2026-04-16', '2026-04-30');
    expect(first + second).toBeCloseTo(month.payableDays, 10);
  });
});

describe('payable days are per calendar day (audit B1)', () => {
  const row = (date: string, status: AttendanceStatus) => ({
    date,
    status,
    isLate: false,
  });
  const paidLeave = (
    startDate: string,
    endDate: string,
    isHalfDay = false,
  ) => ({
    startDate,
    endDate,
    isHalfDay,
    leaveType: { isPaid: true, salaryImpactPercent: 100 },
  });

  it('a paid-leave day that also has a PRESENT row is paid once', () => {
    const rows = ['2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'].map(
      (d) => row(d, AttendanceStatus.PRESENT),
    );
    const s = computeAttendanceSummary(
      rows,
      [paidLeave('2026-11-20', '2026-11-21')],
      [],
      11,
      2026,
    );
    expect(s.payableDays).toBe(4);
  });

  it('payable days never exceed the days in the month', () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      row(
        `2026-11-${String(i + 1).padStart(2, '0')}`,
        AttendanceStatus.PRESENT,
      ),
    );
    const s = computeAttendanceSummary(
      rows,
      [paidLeave('2026-11-05', '2026-11-25')],
      [],
      11,
      2026,
    );
    expect(s.payableDays).toBe(30);
    expect(s.lopDays).toBe(0);
  });

  it('overlapping leaves and duplicate rows on one date still count one day', () => {
    const s = computeAttendanceSummary(
      [
        row('2026-11-03', AttendanceStatus.PRESENT),
        row('2026-11-03', AttendanceStatus.PRESENT),
      ],
      [
        paidLeave('2026-11-03', '2026-11-03'),
        paidLeave('2026-11-03', '2026-11-03'),
      ],
      [],
      11,
      2026,
    );
    expect(s.payableDays).toBe(1);
  });

  it('a half-day leave plus a half-day row is one full day', () => {
    const s = computeAttendanceSummary(
      [row('2026-11-10', AttendanceStatus.HALF_DAY)],
      [paidLeave('2026-11-10', '2026-11-10', true)],
      [],
      11,
      2026,
    );
    expect(s.payableDays).toBe(1);
  });
});

describe('a half-day leave pays one day only when the other half was worked (B8)', () => {
  const stamp = (
    date: string,
    leaveOverriddenStatus: AttendanceStatus | null,
  ) => ({
    date,
    status: AttendanceStatus.HALF_DAY,
    isLate: false,
    source: AttendanceSource.SYSTEM,
    leaveOverriddenStatus,
  });
  const halfLeave = (date: string) => ({
    startDate: date,
    endDate: date,
    isHalfDay: true,
    leaveType: { isPaid: true, salaryImpactPercent: 100 },
  });

  it('no punch on the day: the leave stamp pays only its half', () => {
    const s = computeAttendanceSummary(
      [stamp('2026-07-08', null)],
      [halfLeave('2026-07-08')],
      [],
      7,
      2026,
    );
    expect(s.payableDays).toBe(0.5);
  });

  it('the employee had worked half a day before the leave: half work + half leave = one day', () => {
    const s = computeAttendanceSummary(
      [stamp('2026-07-08', AttendanceStatus.HALF_DAY)],
      [halfLeave('2026-07-08')],
      [],
      7,
      2026,
    );
    expect(s.payableDays).toBe(1);
  });

  it('the day was a full present day before the leave: still one day', () => {
    const s = computeAttendanceSummary(
      [stamp('2026-07-08', AttendanceStatus.PRESENT)],
      [halfLeave('2026-07-08')],
      [],
      7,
      2026,
    );
    expect(s.payableDays).toBe(1);
  });

  it('a real half day worked (not a leave stamp) plus a half-day leave is one day', () => {
    const s = computeAttendanceSummary(
      [
        {
          date: '2026-07-08',
          status: AttendanceStatus.HALF_DAY,
          isLate: false,
          source: AttendanceSource.FACE_API,
          leaveOverriddenStatus: null,
        },
      ],
      [halfLeave('2026-07-08')],
      [],
      7,
      2026,
    );
    expect(s.payableDays).toBe(1);
  });

  it('rows without source information keep the earlier behaviour', () => {
    const s = computeAttendanceSummary(
      [
        {
          date: '2026-07-08',
          status: AttendanceStatus.HALF_DAY,
          isLate: false,
        },
      ],
      [halfLeave('2026-07-08')],
      [],
      7,
      2026,
    );
    expect(s.payableDays).toBe(1);
  });
});

describe('pay is cut only for LWP and Absent days', () => {
  const day = (n: number, status: AttendanceStatus) => ({ date: `2026-10-${String(n).padStart(2, '0')}`, status, isLate: false });
  const month = (over: Record<number, AttendanceStatus> = {}) =>
    Array.from({ length: 31 }, (_, i) => day(i + 1, over[i + 1] ?? AttendanceStatus.PRESENT));
  const paid = { isPaid: true, salaryImpactPercent: 100 };
  const lwp = { isPaid: false, salaryImpactPercent: 0 };
  const leave = (d: number, isHalfDay: boolean, leaveType: typeof paid) => ({ startDate: `2026-10-${String(d).padStart(2, '0')}`, endDate: `2026-10-${String(d).padStart(2, '0')}`, isHalfDay, leaveType });

  it('a half-day attendance row costs nothing', () => {
    const s = computeAttendanceSummary(month({ 5: AttendanceStatus.HALF_DAY }), [], [], 10, 2026);
    expect(s.payableDays).toBe(31);
    expect(s.lopDays).toBe(0);
  });
  it('paid leave costs nothing', () => {
    const s = computeAttendanceSummary(month({ 6: AttendanceStatus.ON_LEAVE }), [leave(6, false, paid)], [], 10, 2026);
    expect(s.payableDays).toBe(31);
    expect(s.lopDays).toBe(0);
  });
  it('an LWP day costs a day, shown as unpaid leave', () => {
    const s = computeAttendanceSummary(month({ 7: AttendanceStatus.ON_LEAVE }), [leave(7, false, lwp)], [], 10, 2026);
    expect(s.payableDays).toBe(30);
    expect(s.unpaidLeaveDays).toBe(1);
  });
  it('a half day of LWP costs only that half', () => {
    const s = computeAttendanceSummary(month({ 7: AttendanceStatus.HALF_DAY }), [leave(7, true, lwp)], [], 10, 2026);
    expect(s.payableDays).toBe(30.5);
  });
  it('an Absent day costs a day, shown as LOP', () => {
    const s = computeAttendanceSummary(month({ 8: AttendanceStatus.ABSENT }), [], [], 10, 2026);
    expect(s.payableDays).toBe(30);
    expect(s.lopDays).toBe(1);
  });
});

describe('half day deduction (company rule)', () => {
  const row = (date: string, status: AttendanceStatus, extra: Record<string, unknown> = {}) => ({ date, status, isLate: false, ...extra });
  const month = Array.from({ length: 30 }, (_, i) => row(`2026-04-${String(i + 1).padStart(2, '0')}`, AttendanceStatus.PRESENT));

  it('pays a half day in full when the rule is off', () => {
    const rows = month.map((r) => (r.date === '2026-04-10' ? row(r.date, AttendanceStatus.HALF_DAY) : r));
    const s = computeAttendanceSummary(rows, [], [], 4, 2026);
    expect(s.payableDays).toBe(30);
    expect(s.lopDays).toBe(0);
  });

  it('pays half when the day is marked halfDayUnpaid, and in full again when half a day of paid leave covers it', () => {
    const rows = month.map((r) => (r.date === '2026-04-10' ? row(r.date, AttendanceStatus.HALF_DAY, { halfDayUnpaid: true }) : r));
    const unpaid = computeAttendanceSummary(rows, [], [], 4, 2026);
    expect(unpaid.payableDays).toBe(29.5);
    expect(unpaid.lopDays).toBe(0.5);
    const covered = computeAttendanceSummary(
      rows,
      [{ startDate: '2026-04-10', endDate: '2026-04-10', isHalfDay: true, leaveType: { isPaid: true, salaryImpactPercent: 100 } }],
      [],
      4,
      2026,
    );
    expect(covered.payableDays).toBe(30);
    expect(covered.lopDays).toBe(0);
  });
});

describe('computeAttendanceSummary incompleteDays', () => {
  const dated = (date: string, status: AttendanceStatus) => ({ date, status, isLate: false, source: AttendanceSource.REGULARIZED }) as any;
  const paidLeave = { startDate: '2026-04-10', endDate: '2026-04-10', isHalfDay: false, leaveType: { isPaid: true, salaryImpactPercent: 100 } } as any;

  it('counts an Incomplete day that nothing pays for', () => {
    const rows = [dated('2026-04-09', AttendanceStatus.PRESENT), dated('2026-04-10', AttendanceStatus.INCOMPLETE)];
    const r = computeAttendanceSummary(rows, [], [], 4, 2026);
    expect(r.incompleteDays).toBe(1);
  });

  it('does not count an Incomplete day that an approved paid leave covers (it is paid, so it is not paid as LOP)', () => {
    const rows = [dated('2026-04-09', AttendanceStatus.PRESENT), dated('2026-04-10', AttendanceStatus.INCOMPLETE)];
    const r = computeAttendanceSummary(rows, [paidLeave], [], 4, 2026);
    expect(r.incompleteDays).toBe(0);
  });
});

describe('workedDays', () => {
  it('does not count a Present day that an approved leave covers', () => {
    const rows = ['2026-11-02', '2026-11-03', '2026-11-04'].map((date) => ({ date, status: AttendanceStatus.PRESENT, isLate: false }));
    const leaves = [
      { startDate: '2026-11-02', endDate: '2026-11-03', isHalfDay: false, leaveType: { isPaid: true, salaryImpactPercent: 100 } },
      { startDate: '2026-11-04', endDate: '2026-11-04', isHalfDay: true, leaveType: { isPaid: true, salaryImpactPercent: 100 } },
    ];
    const s = computeAttendanceSummary(rows as any, leaves as any, [], 11, 2026);
    expect(s.presentDays).toBe(3);
    expect(s.workedDays).toBe(0.5);
    expect(s.paidLeaveDays).toBe(2.5);
  });
});
