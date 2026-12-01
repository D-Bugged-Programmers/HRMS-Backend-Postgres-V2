/**
 * Pure port of the original release's `getEligibleLeaveTypes` filter logic
 * (`leavePolicyEngine.js`) — generic, data-driven off `LeaveType`'s
 * applicability fields, no per-leave-type branching. Extracted from the
 * DB-touching orchestration in leave-balance.service.ts so it's directly
 * unit-testable, same reasoning as employee-query-scope.ts.
 *
 * `applicableGenders` stores Gender enum values (MALE/FEMALE/OTHER,
 * uppercase) — now enforceable since User gained a `gender` field as part
 * of the Employee rich-profile work, unlike when this file was first
 * ported (see the now-stale comment this replaced in schema.prisma).
 */

export interface EligibilityLeaveType {
  applicableDepartments: unknown;
  applicableEmployeeTypes: unknown;
  applicableGenders: unknown;
  // Work location ids / grade names ([] or absent = everyone).
  applicableWorkLocations?: unknown;
  applicableGrades?: unknown;
  minServiceMonths: number;
  maxServiceMonths: number | null;
  // rules.creditOnConfirmation: credited only once the employee is confirmed.
  rules?: unknown;
}

export interface EligibilityEmployee {
  departmentId: string | null;
  employeeType: string;
  joiningDate: Date;
  gender: string | null;
  // The person's own work location, else their department's; their grade. Absent = not checked (callers that do not
  // load them), so a location / grade limit never takes leave away by accident.
  workLocationId?: string | null;
  department?: { workLocationId?: string | null } | null;
  gradeLevel?: string | null;
  // For a type credited on confirmation. Left out = treated as confirmed (callers that do not load it).
  employmentStatus?: string | null;
  confirmationDate?: Date | string | null;
}

// Still before confirmation: on probation (or its extension) or onboarding, with no confirmation date recorded.
const NOT_CONFIRMED = new Set(['ONBOARDING', 'PROBATION', 'EXTENDED_PROBATION']);
export function isConfirmed(employee: EligibilityEmployee): boolean {
  if (employee.confirmationDate) return true;
  if (employee.employmentStatus === undefined) return true;
  return !NOT_CONFIRMED.has(String(employee.employmentStatus ?? ''));
}

// Inclusive of the joining month itself, matching the original release's
// `monthsBetween` (whole calendar months elapsed, not calendar-day-precise).
export function monthsOfService(joiningDate: Date, asOf: Date): number {
  const years = asOf.getUTCFullYear() - joiningDate.getUTCFullYear();
  const months = asOf.getUTCMonth() - joiningDate.getUTCMonth();
  let total = years * 12 + months;
  if (asOf.getUTCDate() < joiningDate.getUTCDate()) total -= 1;
  return Math.max(total, 0);
}

function matchesListFilter(list: unknown, value: string | null): boolean {
  if (!Array.isArray(list) || list.length === 0) return true;
  if (value === null) return false;
  return list.includes(value);
}

/**
 * Why this person does not get this leave type (null = they do). Same rules, in the same order, as isEligible - it is
 * the plain-words reason shown where a balance is missing (e.g. the Leave Balances page).
 */
export function notEligibleReason(
  leaveType: EligibilityLeaveType,
  employee: EligibilityEmployee,
  asOf: Date = new Date(),
): string | null {
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()).join(', ') : '');
  if (!matchesListFilter(leaveType.applicableDepartments, employee.departmentId)) return 'Applies only to certain departments';
  if (!matchesListFilter(leaveType.applicableEmployeeTypes, employee.employeeType)) {
    return `Applies only to ${list(leaveType.applicableEmployeeTypes)} employees (this person is ${String(employee.employeeType).toLowerCase()})`;
  }
  if (!matchesListFilter(leaveType.applicableGenders, employee.gender)) {
    return `Applies only to ${list(leaveType.applicableGenders)} employees${employee.gender ? '' : ' (gender not recorded)'}`;
  }
  if (employee.workLocationId !== undefined || employee.department !== undefined) {
    const location = employee.workLocationId ?? employee.department?.workLocationId ?? null;
    if (!matchesListFilter(leaveType.applicableWorkLocations, location)) return 'Applies only to certain work locations';
  }
  if (employee.gradeLevel !== undefined && !matchesListFilter(leaveType.applicableGrades, employee.gradeLevel)) {
    return 'Applies only to certain grades';
  }
  // Credited on confirmation (e.g. Privilege Leave): nothing while still on probation; once confirmed, the usual
  // pro-rata from the joining date applies.
  if ((leaveType.rules as { creditOnConfirmation?: boolean } | null)?.creditOnConfirmation && !isConfirmed(employee)) {
    return 'Credited only after confirmation';
  }
  const service = monthsOfService(employee.joiningDate, asOf);
  if (service < leaveType.minServiceMonths) {
    return `Needs ${leaveType.minServiceMonths} month${leaveType.minServiceMonths === 1 ? '' : 's'} of service (has ${service})`;
  }
  if (leaveType.maxServiceMonths !== null && service > leaveType.maxServiceMonths) {
    return `Only for the first ${leaveType.maxServiceMonths} months of service (has ${service})`;
  }
  return null;
}

export function isEligible(
  leaveType: EligibilityLeaveType,
  employee: EligibilityEmployee,
  asOf: Date = new Date(),
): boolean {
  return notEligibleReason(leaveType, employee, asOf) === null;
}
