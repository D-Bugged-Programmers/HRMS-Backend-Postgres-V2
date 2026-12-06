// Purpose: Who may take a loan or salary advance.
// Important: only a confirmed, permanent employee. Interns, trainees, contract staff and anyone still on probation
//   (or on extended probation) are not eligible. Confirming someone on probation also turns their type into
//   Permanent (see EmployeeProfileService), so both conditions hold for a normal confirmation.

// Told to the approver when someone who is not confirmed and permanent applies: they are not blocked, the approver decides.
export const LOAN_ELIGIBILITY_NOTE = 'Note: this employee is not a confirmed permanent employee.';

const STATUS_LABEL: Record<string, string> = {
  ONBOARDING: 'Onboarding',
  PROBATION: 'Probation',
  EXTENDED_PROBATION: 'Extended probation',
  CONFIRMED: 'Confirmed',
  RESIGNED: 'Resigned',
  RELEASED: 'Released',
  TERMINATED: 'Terminated',
  ABSCONDED: 'Absconded',
  ON_HOLD: 'On hold',
};

// Which of the two conditions is not met, in the words the profile uses: Employment status (the stage) and Employee
// category (the kind of job). Null when the employee is eligible.
export function loanIneligibilityReason(employee: {
  employmentStatus?: string | null;
  employeeType?: string | null;
}): string | null {
  const reasons: string[] = [];
  if (employee.employmentStatus !== 'CONFIRMED') {
    const status = employee.employmentStatus ? STATUS_LABEL[employee.employmentStatus] ?? employee.employmentStatus : 'not set';
    reasons.push(`Employment status is ${status}, not Confirmed`);
  }
  const type = employee.employeeType ?? 'permanent';
  if (type !== 'permanent') {
    reasons.push(`Employee category is ${type.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())}, not Permanent`);
  }
  return reasons.length ? `${reasons.join('; ')}.` : null;
}

export const LOAN_ELIGIBILITY_MESSAGE =
  'Loans and advances are only for confirmed, permanent employees. Employees on probation, interns and other non-permanent staff are not eligible.';

export function isLoanEligible(employee: {
  employmentStatus?: string | null;
  employeeType?: string | null;
}): boolean {
  return (
    employee.employmentStatus === 'CONFIRMED' &&
    (employee.employeeType ?? 'permanent') === 'permanent'
  );
}
