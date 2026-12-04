import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  ValidateNested,
} from 'class-validator';

// Deliberately loose/untyped per-field validation — same reasoning as
// ImportRowDto (attendance) and BulkImportHolidaysDto's rows: this is a
// row-level fail-but-continue import, so a single malformed row (missing
// name, bad email) must land in bulkCreate()'s `failed` array rather than
// rejecting the entire batch with a 400 before it even reaches the service.
// Real validation happens row-by-row in EmployeesService.bulkCreate.
// @IsOptional() (with no type-specific validator) is what makes
// class-validator's `whitelist: true` recognize these as known DTO
// properties — an @ApiProperty()-only field with zero validator decorators
// gets silently stripped by whitelist, then rejected by
// forbidNonWhitelisted as an "unrecognized" property.
class BulkEmployeeRowDto {
  @ApiProperty()
  @IsOptional()
  name!: unknown;

  @ApiProperty()
  @IsOptional()
  email!: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  designation?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  contactNumber?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  gender?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  joiningDate?: unknown;

  // Optional: Company setting / Required / Not required (blank = company setting).
  @ApiPropertyOptional()
  @IsOptional()
  selfieAtPunch?: unknown;

  // Optional: Company setting / Mobile app / Biometric device / Both (blank = company setting).
  @ApiPropertyOptional()
  @IsOptional()
  attendanceMethod?: unknown;

  // Matches the manual "Add Employee" form's own required fields — see
  // EmployeesService.bulkCreate's row-by-row validation, which requires
  // these the same way the form does (department/employeeCategory/
  // employeeType matched by name/value against the org's actual lists,
  // role matched against the Role enum). personalEmail is what makes the
  // welcome email actually send for bulk-imported rows, same as the manual
  // form's Personal Email field.
  @ApiPropertyOptional()
  @IsOptional()
  personalEmail?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  department?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  employeeCategory?: unknown;

  // Required, matched by name against the org's work locations (like department).
  @ApiPropertyOptional()
  @IsOptional()
  workLocation?: unknown;

  // Optional: who the person reports to - an employee code, a login email or (when unique) a full name. Required for everyone but an
  // Admin, like the Add Employee form, unless the import allows incomplete rows.
  @ApiPropertyOptional()
  @IsOptional()
  reportingManager?: unknown;

  // Optional: the date of birth (YYYY-MM-DD).
  @ApiPropertyOptional()
  @IsOptional()
  dateOfBirth?: unknown;

  // Optional: an employee code to keep exactly as written (it must fit the company's ID format); blank = the next one of the series is issued.
  @ApiPropertyOptional()
  @IsOptional()
  employeeCode?: unknown;

  // Optional: the company (sister-company name) to give the employee; blank = the default company, if any.
  @ApiPropertyOptional()
  @IsOptional()
  company?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  role?: unknown;

  @ApiPropertyOptional()
  @IsOptional()
  employeeType?: unknown;

  // Optional Yes / No: live tracking for this person (only when the company has the feature on).
  @ApiPropertyOptional()
  @IsOptional()
  liveTracking?: unknown;

  // Optional Yes / No: overtime for this person (overrides rule sets); blank = follow them.
  @ApiPropertyOptional()
  @IsOptional()
  overtime?: unknown;

  // Optional: the company's own (custom) fields, { fieldKey: typed value }. Compulsory ones are enforced per row.
  @ApiPropertyOptional()
  @IsOptional()
  customFields?: unknown;
}

export class BulkCreateEmployeesDto {
  @ApiProperty({ type: [BulkEmployeeRowDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => BulkEmployeeRowDto)
  rows!: BulkEmployeeRowDto[];

  // Batch-level choice (default true), not per-row — mirrors the manual "Add
  // Employee" form's Email/No-email radio, but applied once to the whole
  // import instead of once per employee. When false, EmployeesService.create()
  // still creates every row and generates a password as normal; it just
  // never sends the welcome email for this batch, and bulkCreate() surfaces
  // each row's generatedPassword in `created` so the caller can hand it out
  // directly (see the "Download Credentials" flow in Employees.tsx).
  @ApiPropertyOptional({
    default: true,
    description:
      'Whether to email each imported employee their welcome/set-password link. Defaults to true. When false, generated passwords are returned in the response instead.',
  })
  @IsOptional()
  @IsBoolean()
  sendWelcomeEmail?: boolean;

  // true: check every row (the same rules, plus duplicate email / phone / code in the file or already in use, and the plan's
  // employee limit) and create nothing, so problems show before anyone is added or emailed.
  @ApiPropertyOptional({ description: 'true: check every row and create nothing.' })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  // true: a row that is missing required details (gender, department, designation...) is still imported with them left blank, to be added
  // later; each row says what is missing. A value that is present but wrong (a department that does not exist...) is still refused.
  @ApiPropertyOptional({ description: 'true: import rows that are missing required details and add them later.' })
  @IsOptional()
  @IsBoolean()
  allowIncomplete?: boolean;
}
