// Purpose: covering half days from leave (Attendance rules > "Cover half days from leave").
// Responsibilities: planHalfDayCover picks, for each half day of the month, the first leave type in the company's order
//   that still has 0.5 day free, so payroll pays that day in full; halfDayCoverRemark words the leave it becomes.
// Important: a plan only. Payroll records the leave (and tells the employee) when the run is locked, so recalculating
//   before then changes nothing; a half day with no balance left anywhere stays unpaid.

export interface HalfDayCover {
  date: string;
  leaveTypeId: string;
  leaveTypeName: string;
  // The leave recorded for it when the run was locked (absent until then).
  leaveId?: string;
}

export interface CoverCandidate {
  id: string;
  name: string;
  // Days free per leave year (key = leave-year number), already net of leave pending approval.
  availableByYear: Map<number, number>;
}

/**
 * The cover for each half-day date, oldest first. `yearOf` maps a date to its leave year. Each leave type is used in
 * the order given until its free days run out; a date no type can cover is left out (it stays a half day unpaid).
 */
export function planHalfDayCover(
  halfDayDates: string[],
  candidates: CoverCandidate[],
  yearOf: (date: string) => number,
): HalfDayCover[] {
  const free = candidates.map((c) => ({ ...c, availableByYear: new Map(c.availableByYear) }));
  const out: HalfDayCover[] = [];
  for (const date of [...new Set(halfDayDates)].sort()) {
    const year = yearOf(date);
    const pick = free.find((c) => (c.availableByYear.get(year) ?? 0) >= 0.5);
    if (!pick) continue;
    pick.availableByYear.set(year, (pick.availableByYear.get(year) ?? 0) - 0.5);
    out.push({ date, leaveTypeId: pick.id, leaveTypeName: pick.name });
  }
  return out;
}

// A leave type that can be taken as half a day: half days allowed and no minimum of more than half a day.
export function halfDayAllowed(rules: unknown): boolean {
  const r = (rules ?? {}) as { allowHalfDay?: boolean; minDurationDays?: number | null };
  return r.allowHalfDay !== false && !(typeof r.minDurationDays === 'number' && r.minDurationDays > 0.5);
}

export const halfDayCoverRemark = 'Half day covered from leave balance at payroll (late arrival or short working hours).';
