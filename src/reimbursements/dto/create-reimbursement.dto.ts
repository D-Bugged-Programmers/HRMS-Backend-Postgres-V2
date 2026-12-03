import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsNumber,
  IsOptional,
  Min,
  MaxLength,
  IsString,
  Max,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ReimbursementCategory } from '@prisma/client';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

// The most one claim (or one date of a claim) can be: ₹10 lakh, the same figure the web and mobile forms stop at.
// Claims already saved are not re-checked.
export const MAX_REIMBURSEMENT_AMOUNT = 1_000_000;
const OVER_MAX = 'A claim can be at most ₹10,00,000.';

export class CreateReimbursementDto {
  // Required: every claim names what it is for.
  @ApiProperty({ enum: ReimbursementCategory })
  @IsEnum(ReimbursementCategory, { message: 'Choose a category for the claim.' })
  category!: ReimbursementCategory;

  @ApiProperty()
  // Rupees and paise: more than two decimals is a typing error, and ₹0.001 is not a claim.
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_REIMBURSEMENT_AMOUNT, { message: OVER_MAX })
  amount!: number;

  @ApiProperty({ example: '2026-06-10' })
  @IsValidCalendarDateString()
  claimDate!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  receiptUrl?: string;
}

// One date of a multi-date claim.
export class ReimbursementBatchItemDto {
  @ApiProperty({ example: '2026-06-10' })
  @IsValidCalendarDateString()
  claimDate!: string;

  @ApiProperty()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_REIMBURSEMENT_AMOUNT, { message: OVER_MAX })
  amount!: number;

  // A note for this date; falls back to the claim-level description.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;
}

// One category and receipt, several dates: each item becomes its own claim.
export class CreateReimbursementBatchDto {
  // Required: every claim names what it is for.
  @ApiProperty({ enum: ReimbursementCategory })
  @IsEnum(ReimbursementCategory, { message: 'Choose a category for the claim.' })
  category!: ReimbursementCategory;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  receiptUrl?: string;

  @ApiProperty({ type: [ReimbursementBatchItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(31)
  @ValidateNested({ each: true })
  @Type(() => ReimbursementBatchItemDto)
  items!: ReimbursementBatchItemDto[];
}
