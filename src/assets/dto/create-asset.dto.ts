import { IsIndianMobile } from '../../common/indian-mobile';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AssetCondition, AssetInventoryStatus } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

// Dates arrive as plain YYYY-MM-DD strings (same convention as every other
// date-carrying DTO in this app — see CreateEmployeeAssetDto.allocatedDate)
// and are widened to a DateTime by the service. Also used by assets.service.ts
// for the bulk-import row validator, which isn't a class-validator DTO field.
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class CreateAssetDto {
  // Optional — the service auto-generates AST-0001-style codes when the
  // caller leaves this blank.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  assetCode?: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  assetName!: string;

  @ApiProperty({ description: 'OrgListItem id of type ASSET_CATEGORY' })
  @IsNotEmpty()
  @IsString()
  categoryId!: string;

  // Required by the service only when the chosen category is named "Other".
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  categorySpecify?: string;

  @ApiProperty()
  @IsString()
  @Matches(/\S/, { message: 'Brand is required.' })
  brand!: string;

  @ApiProperty()
  @IsString()
  @Matches(/\S/, { message: 'Model is required.' })
  model!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  assetTag?: string;

  @ApiProperty()
  @IsString()
  @Matches(/\S/, { message: 'Serial Number is required.' })
  serialNumber!: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  purchasedFrom!: string;

  @ApiProperty({ example: '2026-06-10' })
  @IsValidCalendarDateString()
  purchaseDate!: string;

  @ApiProperty({ description: 'Required; 0 is accepted.' })
  @IsNumber()
  @Min(0, { message: 'purchaseCost cannot be negative.' })
  purchaseCost!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsIndianMobile()
  vendorContact?: string;

  @ApiProperty()
  @IsString()
  @Matches(/\S/, { message: 'Invoice Number is required.' })
  invoiceNumber!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  poNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  location?: string;

  @ApiProperty({ enum: AssetCondition })
  @IsEnum(AssetCondition)
  condition!: AssetCondition;

  @ApiProperty({ enum: AssetInventoryStatus })
  @IsEnum(AssetInventoryStatus)
  status!: AssetInventoryStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  usefulLifeMonths?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  remarks?: string;

  // --- Warranty (also settable on its own via PATCH /assets/:id/warranty) ---

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  warrantyProvider?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  warrantyNumber?: string;

  @ApiPropertyOptional({ example: '2026-06-10' })
  @IsOptional()
  @IsValidCalendarDateString()
  warrantyStartDate?: string;

  @ApiPropertyOptional({ example: '2028-06-09' })
  @IsOptional()
  @IsValidCalendarDateString()
  warrantyEndDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  warrantyPeriodMonths?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsIndianMobile()
  supportContact?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  supportEmail?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsIndianMobile()
  supportPhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  warrantyTerms?: string;
}
