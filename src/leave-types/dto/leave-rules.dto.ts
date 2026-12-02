import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

// Mirrors the original release's LeaveType.rules JSON shape exactly — read
// generically by the future Leave-requests module's rule-checking logic,
// never branched on per-leave-type name.
export class LeaveRulesDto {
  @ApiPropertyOptional({ default: 0.5 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(365)
  minDurationDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(365)
  maxDurationDays?: number | null;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  noticePeriodDays?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  allowBackdated?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  maxBackdateDays?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  allowFutureDated?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  maxAdvanceDays?: number | null;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  allowHalfDay?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  sandwichLeaveApplies?: boolean;

  @ApiPropertyOptional({
    default: false,
    description: 'Sandwich rule: weekly offs inside (or between) leaves of this type are charged as leave days.',
  })
  @IsOptional()
  @IsBoolean()
  sandwichWeeklyOffs?: boolean;

  @ApiPropertyOptional({
    default: false,
    description: 'Sandwich rule: holidays inside (or between) leaves of this type are charged as leave days.',
  })
  @IsOptional()
  @IsBoolean()
  sandwichHolidays?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  restrictPrefixSuffixHoliday?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  maxConsecutiveDays?: number | null;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  minGapBetweenRequestsDays?: number;

  // At most this many requests of this type in a calendar year (e.g. PL in at most 2 separate periods). null = no limit.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxRequestsPerYear?: number | null;

  // The year maxRequestsPerYear counts in: the calendar year (default) or the company's leave year.
  @ApiPropertyOptional({ enum: ['CALENDAR', 'LEAVE_YEAR'] })
  @IsOptional()
  @IsIn(['CALENDAR', 'LEAVE_YEAR'])
  requestsYearBasis?: 'CALENDAR' | 'LEAVE_YEAR';

  // Joining-month proration in half months: joined on the 1st = full month, 2nd-15th = half, after the 15th = none.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  prorateHalfMonths?: boolean;

  // Optional holiday quota: this type can be used only on the company's optional holidays (the annual quota = how many).
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  onlyOnOptionalHolidays?: boolean;

  // At most this many days of this type in any calendar month (e.g. CL up to 2 days a month). null = no limit.
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0.5)
  maxDaysPerMonth?: number | null;

  // No other leave type may be taken in a month this type is taken in (and the other way round).
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  noOtherLeaveSameMonth?: boolean;

  // Credited only once the employee is confirmed (off probation); the credit is then pro-rated from the joining date.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  creditOnConfirmation?: boolean;

  // Only HR and Admin can record this leave (for example Sabbatical or a special grant): an employee cannot apply for it
  // themselves, and it is left out of the list of leave types they can apply for.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  hrOnly?: boolean;

  // Fills the end date by itself from the days granted when an employee picks the start date (event-based leave counted
  // in calendar days, e.g. Maternity: the statutory 182 days). The employee can still change it.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  autoEndDate?: boolean;

  // On duty (Out-door Duty, training, client visit...): an approved request counts the day as Present and paid, not as
  // leave taken. Usually with an unlimited allocation and a notice period.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  countsAsPresent?: boolean;
}

export class CarryForwardDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  allowed?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(365)
  maxDays?: number;

  // Months after the leave year starts when the carried-in balance lapses; halves allowed (2.5 = 15 days into the third
  // month, e.g. April + 2.5 = usable to 15 June).
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(24)
  expiryMonths?: number | null;
}

export class NegativeBalanceDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  allowed?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(365)
  maxNegativeDays?: number;
}

export class EncashmentRulesDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  allowed?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(365)
  maxDaysPerYear?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(365)
  minBalanceToRetain?: number;
}

// Settings of an EVENT_BASED leave type (see LeaveType.eventGrant). The maximum days per event is the type's annualQuota.
export class EventGrantDto {
  @ApiPropertyOptional({ enum: ['CALENDAR_DAYS', 'WORKING_DAYS'] })
  @IsOptional()
  @IsIn(['CALENDAR_DAYS', 'WORKING_DAYS'])
  unit?: 'CALENDAR_DAYS' | 'WORKING_DAYS';

  @ApiPropertyOptional({ enum: ['ONCE_PER_EVENT', 'MIN_INTERVAL'] })
  @IsOptional()
  @IsIn(['ONCE_PER_EVENT', 'MIN_INTERVAL'])
  repeatPolicy?: 'ONCE_PER_EVENT' | 'MIN_INTERVAL';

  @ApiPropertyOptional({
    description:
      'Months that must pass between two events (repeatPolicy MIN_INTERVAL).',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(600)
  minIntervalMonths?: number;

  @ApiPropertyOptional({
    description:
      'Days that must pass between two events (repeatPolicy MIN_INTERVAL).',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(36500)
  minIntervalDays?: number;

  @ApiPropertyOptional({
    description: 'YYYY-MM-DD; no grant can take effect before this date.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  effectiveFrom?: string | null;
}
