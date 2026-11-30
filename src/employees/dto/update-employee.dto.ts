import { IsIndianMobile } from '../../common/indian-mobile';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
  IsArray,
  ArrayMaxSize,
} from 'class-validator';
import {
  EmploymentStatus,
  Gender,
  Role,
  AttendanceMethod,
  LocationRequirement,
  SelfieRequirement,
} from '@prisma/client';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';
import { NormalizeEmail, Trim } from '../../common/normalize-input';
import { IsReasonableJoiningDate } from '../../common/is-reasonable-joining-date.validator';
import {
  PERSON_NAME_MAX_LENGTH,
  PERSON_NAME_MESSAGE,
  PERSON_NAME_PATTERN,
} from '../../common/person-name';

// Note: employeeId is deliberately not editable through this DTO at all
// (not even by HR/Admin) — unlike the original release, which technically
// allowed it via LOCKED_FIELDS_FOR_EMPLOYEE's asymmetric self-vs-HR split.
// It's auto-generated and uniquely constrained per org; a general update
// endpoint isn't the right place to let it be hand-edited.
export class UpdateEmployeeDto {
  // This person's own weekly offs, replacing their department's: weekday numbers (0=Sunday..6=Saturday) or
  // { day, occurrences } for the 2nd/4th Saturday style. null or [] = follow the department. Admin / HR only.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsArray()
  weeklyOffsOverride?: Array<number | { day: number; occurrences: number[] }> | null;

  // This person's own work schedule, replacing their department's (null = follow the department). Admin / HR only.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsUUID()
  workScheduleId?: string | null;

  // Trimmed + non-empty when present: a whitespace-only name used to be
  // stored as-is.
  @ApiPropertyOptional()
  @Trim()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(PERSON_NAME_MAX_LENGTH)
  @Matches(PERSON_NAME_PATTERN, { message: `name ${PERSON_NAME_MESSAGE}` })
  name?: string;

  // Locked for self-update — see employee-field-lock.ts.
  @ApiPropertyOptional()
  @NormalizeEmail()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @ApiPropertyOptional({
    description:
      "Per-employee work location override (geo-fence + state). Falls back to the department's location when unset; null clears the override.",
  })
  @IsOptional()
  @IsUUID()
  workLocationId?: string | null;

  @ApiPropertyOptional({
    description:
      'Per-employee, not org-wide: when true, this employee must have an effective work location (own or department) to punch in/out — see AttendanceService.selfPunch. Off by default; turn on for an office-based employee, leave off for remote/field staff.',
  })
  @IsOptional()
  @IsBoolean()
  requireWorkLocationForPunch?: boolean;

  // HR/Admin only (see employee-field-lock.ts).
  @ApiPropertyOptional({ enum: SelfieRequirement })
  @IsOptional()
  @IsEnum(SelfieRequirement)
  selfieRequirement?: SelfieRequirement;

  // HR/Admin only (see employee-field-lock.ts). DEFAULT follows the organization's attendance setting.
  @ApiPropertyOptional({ enum: LocationRequirement })
  @IsOptional()
  @IsEnum(LocationRequirement)
  locationRequirement?: LocationRequirement;

  // HR/Admin only (see employee-field-lock.ts). DEFAULT follows the organization's attendance setting.
  @ApiPropertyOptional({ enum: AttendanceMethod })
  @IsOptional()
  @IsEnum(AttendanceMethod)
  attendanceMethod?: AttendanceMethod;

  // Locked for self-update, AND locked for HR (Admin only) — mirrors the
  // original release exactly: even hr_admin couldn't change designation.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  designation?: string;

  // Locked for self-update (see employee-field-lock.ts) but, unlike
  // designation, HR can set these too — no old-system precedent restricting
  // them to Admin-only.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  gradeLevel?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  employeeCategory?: string;

  // Not format-validated — Profile.tsx's self-service edit sends this via
  // PhoneInput as "+<dialcode> <national>" (e.g. "+91 9876543210"), while
  // the admin "Add/Edit Employee" form sends plain 10-digit input (see
  // create-employee.dto.ts's sibling field). A single regex can't satisfy
  // both real, already-shipped formats on this one shared column.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  // Indian mobile (10 digits, first digit 6-9, optional +91) - same rule as the PhoneInput on every screen.
  @IsIndianMobile()
  contactNumber?: string;

  // Marked present on every working day without punching (shown with the person's own shift timings; absent only on approved leave; payroll counts the days).
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  alwaysPresent?: boolean;

  // Overtime for this person (overrides rule sets and the company policy); null / left out = follow them.
  @ApiPropertyOptional({ enum: ['ELIGIBLE', 'NOT_ELIGIBLE'], nullable: true })
  @IsOptional()
  @IsIn(['ELIGIBLE', 'NOT_ELIGIBLE'])
  overtimeEligibility?: 'ELIGIBLE' | 'NOT_ELIGIBLE' | null;

  // Live tracking of a field employee (only when the company has the feature on; Admin / HR only). Switching it on tells the person
  // and asks them to agree in the app; it is applied through FieldTrackingService, never written straight to the record.
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  fieldTrackingEnabled?: boolean;

  // YYYY-MM-DD the marking starts from (today when left out as it is switched on).
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'alwaysPresentFrom must be YYYY-MM-DD.',
  })
  alwaysPresentFrom?: string;

  // The company (brand) whose name and logo this person's payslips, letters and emails carry. Blank/omitted = the default company
  // brand if one is set, else the organization's own. null = the organization's own, even when a default exists.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsUUID()
  brandId?: string | null;

  // Self-editable — feeds LeaveType.applicableGenders eligibility filtering
  // (leave-eligibility.ts), which has no other way to be set.
  @ApiPropertyOptional({ enum: Gender })
  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender;

  @ApiPropertyOptional()
  @IsOptional()
  @IsReasonableJoiningDate()
  joiningDate?: string;

  @ApiPropertyOptional({ enum: Role })
  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  reportingManagerId?: string;

  // Further managers beyond the primary one (the "Reporting managers" multi-select: the first pick is the primary, the rest
  // are listed here). They can approve and are notified like the primary. An Admin reports to nobody, so it is cleared then.
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID('all', { each: true })
  additionalReportingManagerIds?: string[];

  @ApiPropertyOptional({ enum: EmploymentStatus })
  @IsOptional()
  @IsEnum(EmploymentStatus)
  employmentStatus?: EmploymentStatus;

  // The company's own status (Organization > People > Employment Statuses): its key, or a built-in status key. The employment status
  // above is then set to the built-in one it follows. null puts the person back on a plain built-in status.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  employmentStatusKey?: string | null;

  // The date the employee was confirmed from (only for a Confirmed employee; set automatically when the status changes).
  @ApiPropertyOptional({ example: '2026-10-01' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'confirmationDate must be a date in YYYY-MM-DD form.',
  })
  confirmationDate?: string;

  // When probation ends (only for someone on probation). Shows in the Probation Tracker; blank = no date set yet.
  @ApiPropertyOptional({ example: '2027-01-31' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'probationEndDate must be a date in YYYY-MM-DD form.',
  })
  probationEndDate?: string;

  // Missing from this DTO entirely until now — the Edit Employee form
  // always sends it (create and edit share one payload builder on the
  // frontend), so every edit save 400'd with "property employeeType
  // should not exist" (forbidNonWhitelisted). Locked for self-update, same
  // tier as designation/gradeLevel/employeeCategory — see
  // employee-field-lock.ts.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  employeeType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // Standing opt-out from bulk payroll runs — see the User.excludeFromPayroll
  // schema comment. A plain flag with no side effects (unlike isActive
  // above), so no special-casing needed in EmployeesService.update().
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  excludeFromPayroll?: boolean;

  // Exempt from the Labour Welfare Fund (managerial, or supervisory above the wage limit) — see the User.lwfExempt
  // schema comment. HR/Admin only, via the field lock below.
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  lwfExempt?: boolean;

  // Outside EPS (the pension scheme) - see the User.epsExcluded schema comment. HR/Admin only, via the field lock.
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  epsExcluded?: boolean;

  // Last day outside EPS, YYYY-MM-DD; empty/null = excluded with no end date. Only meaningful with epsExcluded.
  @ApiPropertyOptional()
  @IsOptional()
  @ValidateIf((_o, v) => v !== null && v !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'epsExcludedUntil must be a date in YYYY-MM-DD format.',
  })
  epsExcludedUntil?: string | null;

  // Durable relativeKey from POST /files/upload/profile-photos — never a
  // signed URL (see file-token.ts). Self-editable, not in the HR-only
  // locked-fields list.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  profileImage?: string;

  // Only consulted when this update flips isActive true -> false and the
  // employee being deactivated is currently the reportingManagerId of at
  // least one other active employee — required in that case (the service
  // rejects the deactivation otherwise) so those direct reports are never
  // left pointing at a manager who can no longer log in. Not a persisted
  // column on User itself; see EmployeesService.update().
  @ApiPropertyOptional({
    description:
      "Required when deactivating (isActive:false) an employee who is still another employee's reportingManagerId — the id of the replacement manager to reassign those direct reports to.",
  })
  @IsOptional()
  @IsUUID()
  reassignManagerId?: string;

  // Movement-history metadata (never persisted on User) — recorded on the EmployeeMovement row(s) written
  // when departmentId / designation / gradeLevel / reportingManagerId changes. The change itself is applied
  // immediately; effectiveDate is history-only (no future-dated application). Defaults to today.
  @ApiPropertyOptional({ example: '2026-10-01' })
  @IsOptional()
  @IsValidCalendarDateString()
  effectiveDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  changeReason?: string;

  // Flags a designation/grade change as a promotion (PROMOTION movement + timeline event) rather than a
  // plain DESIGNATION_CHANGE.
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPromotion?: boolean;
}
