import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { LeaveStatus } from '@prisma/client';
import type { ReportFormat } from '../report-export';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

const FORMATS: ReportFormat[] = ['xlsx', 'csv', 'pdf'];

class FormatQueryDto {
  @ApiPropertyOptional({ enum: FORMATS, default: 'xlsx' })
  @IsOptional()
  @IsIn(FORMATS)
  format?: ReportFormat;
}

export class AttendanceReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional({ example: '2026-06-01' })
  @IsOptional()
  @IsValidCalendarDateString()
  from?: string;

  @ApiPropertyOptional({ example: '2026-06-30' })
  @IsOptional()
  @IsValidCalendarDateString()
  to?: string;

  @ApiPropertyOptional({ description: 'Department id' })
  @IsOptional()
  @IsUUID()
  department?: string;
}

export class LeaveReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional({ enum: LeaveStatus })
  @IsOptional()
  @IsEnum(LeaveStatus)
  status?: LeaveStatus;

  @ApiPropertyOptional({
    example: '2026-06-01',
    description: 'Leave overlapping this date or later',
  })
  @IsOptional()
  @IsValidCalendarDateString()
  from?: string;

  @ApiPropertyOptional({
    example: '2026-06-30',
    description: 'Leave overlapping this date or earlier',
  })
  @IsOptional()
  @IsValidCalendarDateString()
  to?: string;
}

export class LeaveBalanceReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;
}

export class EmployeeLeaveHistoryReportQueryDto extends FormatQueryDto {
  @ApiProperty()
  @IsUUID()
  employeeId!: string;

  @ApiPropertyOptional({
    example: '2026-06-01',
    description: 'Leave overlapping this date or later',
  })
  @IsOptional()
  @IsValidCalendarDateString()
  from?: string;

  @ApiPropertyOptional({
    example: '2026-06-30',
    description: 'Leave overlapping this date or earlier',
  })
  @IsOptional()
  @IsValidCalendarDateString()
  to?: string;
}

export class DepartmentLeaveSummaryReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional({ example: '2026-06-01' })
  @IsOptional()
  @IsValidCalendarDateString()
  from?: string;

  @ApiPropertyOptional({ example: '2026-06-30' })
  @IsOptional()
  @IsValidCalendarDateString()
  to?: string;
}

export class PayrollReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;

  // Bank transfer file only. 'standard' = the register-style columns; 'bulk' = a beneficiary-per-row layout for a
  // bank's bulk-upload portal (name, account, IFSC, amount, mode, narration, payslip number as the reference).
  @ApiPropertyOptional({ enum: ['standard', 'bulk'] })
  @IsOptional()
  @IsIn(['standard', 'bulk'])
  layout?: 'standard' | 'bulk';

  // 'ALL' (or left out) = every company; 'MAIN' = people with no sister company; or a sister company's id. A sister company's report
  // lists only its people and prints its own registration codes.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  companyId?: string;
}

export class PayrollAuditReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional({ example: '2026-06-01' })
  @IsOptional()
  @IsValidCalendarDateString()
  from?: string;

  @ApiPropertyOptional({ example: '2026-06-30' })
  @IsOptional()
  @IsValidCalendarDateString()
  to?: string;
}

export class HeadcountReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional({ default: 12 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(120)
  months?: number;
}

// Reports > Salary structures: every active employee's structure as on a date (today when blank).
export class SalaryStructuresReportQueryDto extends FormatQueryDto {
  @ApiPropertyOptional({ example: '2026-11-27' })
  @IsOptional()
  @IsValidCalendarDateString()
  asOf?: string;

  // Same as the payroll reports: 'ALL' / blank = everyone, 'MAIN' = people with no sister company, or a sister company's id.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  companyId?: string;
}
