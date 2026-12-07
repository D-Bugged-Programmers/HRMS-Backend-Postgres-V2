import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  MinLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class PayrollLineDto {
  @ApiPropertyOptional()
  @IsString()
  code!: string;

  @ApiPropertyOptional()
  @IsString()
  name!: string;

  @ApiPropertyOptional()
  @IsNumber()
  @Min(0)
  amount!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  taxable?: boolean;

  // What calculate() stamped on the line (e.g. the loan an EMI belongs to), sent back unchanged by the edit screen.
  // adjust() refuses a source id the payroll does not already carry.
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  sourceIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cycleKey?: string;
}

export class AdjustPayrollDto {
  @ApiPropertyOptional({ type: [PayrollLineDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PayrollLineDto)
  earnings?: PayrollLineDto[];

  @ApiPropertyOptional({ type: [PayrollLineDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PayrollLineDto)
  deductions?: PayrollLineDto[];

  // Mandatory: a manual change to money must say why (it is kept in the audit trail with the before and after).
  @ApiProperty({
    description: 'Why the payroll is being edited (min 5 characters)',
  })
  @IsString()
  @MinLength(5)
  reason!: string;

  // Manual correction to this one run's LOP day count — calculate() derives
  // it from attendance/leave records, but a real-world exception (a missed
  // regularization, a verbal approval never logged, an approved LOP the
  // employee's own department forgot to convert to an actual leave record)
  // sometimes needs HR to just override the number directly, same as they
  // already can for any earnings/deductions line above. payableDays is
  // recomputed to stay consistent (see adjust() in payroll.service.ts) —
  // everything else on attendanceSummary (present/absent/leave counts,
  // overtime, etc.) is left exactly as calculate() derived it.
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  lopDaysOverride?: number;
  // Manual correction to this one run's Leave Without Pay day count (unpaid leave), for the same real-world reasons as
  // the LOP correction above: an LWP never logged as a leave, or one logged by mistake. payableDays follows it.
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  lwpDaysOverride?: number;

  // Days of pay deducted for late marks, typed by hand: the Late Mark Deduction is worked out again from them.
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  latePenaltyDaysOverride?: number;
}

// What the edit screen sends to see a day correction worked out before saving it.
export class PreviewAdjustPayrollDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  lopDaysOverride?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  lwpDaysOverride?: number;

  // Days of pay deducted for late marks, typed by hand: the Late Mark Deduction is worked out again from them.
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  latePenaltyDaysOverride?: number;
}
