// Purpose: the "Company default" work schedule - the timing used by people with no department and no schedule of their own.
// Important: the attendance engine keeps reading the organization's attendance preferences; marking (or editing) the default
//   schedule copies its timing there. Grace and minimum hours are not part of a schedule and stay in Organization Settings.

// The preference keys the default schedule owns: Organization Settings cannot change them once a default is chosen.
export const DEFAULT_SCHEDULE_KEYS = [
  'defaultScheduleId',
  'defaultShiftStartTime',
  'defaultShiftEndTime',
  'defaultBreakMinutes',
  'defaultCrossesMidnight',
  'defaultWorkWeek',
  'defaultWorkingHoursPerDay',
  'weekendDays',
  'alternateWeeklyOffs',
] as const;

export function prefsFromSchedule(s: { id: string; startTime: string; endTime: string; breakMinutes: number; workingDays: unknown; alternateWeeklyOffs: unknown }) {
  const working = (s.workingDays as number[]) ?? [];
  const alternates = (s.alternateWeeklyOffs as { day: number; occurrences: number[] }[]) ?? [];
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const span = (minutes(s.endTime) - minutes(s.startTime) + 24 * 60) % (24 * 60);
  return {
    defaultScheduleId: s.id,
    defaultShiftStartTime: s.startTime,
    defaultShiftEndTime: s.endTime,
    defaultBreakMinutes: s.breakMinutes,
    defaultCrossesMidnight: minutes(s.endTime) <= minutes(s.startTime),
    defaultWorkWeek: 'custom',
    defaultWorkingHoursPerDay: Math.round(((span - s.breakMinutes) / 60) * 100) / 100,
    // Same shape Organization Settings stores: every day not always worked, with the alternate pattern beside it.
    weekendDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => !working.includes(d)),
    alternateWeeklyOffs: alternates,
  };
}

export const defaultScheduleIdOf = (prefs: unknown): string | null => {
  const id = (prefs as { defaultScheduleId?: unknown } | null | undefined)?.defaultScheduleId;
  return typeof id === 'string' && id ? id : null;
};
