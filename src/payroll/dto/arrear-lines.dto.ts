import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ArrearLinePreviewDto {
  @ApiProperty({ enum: ['LOP', 'REVISION'] })
  @IsIn(['LOP', 'REVISION'])
  type!: 'LOP' | 'REVISION';

  // The month the arrears belong to (the first one, for a revision).
  @ApiProperty() @IsInt() @Min(1) @Max(12) fromMonth!: number;
  @ApiProperty() @IsInt() @Min(2000) @Max(2100) fromYear!: number;

  // Last month of a salary revision (default: the same month).
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(12) toMonth?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(2000) @Max(2100) toYear?: number;

  // Unpaid days being paid back (type LOP).
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0.5) @Max(31) days?: number;
}

export class ArrearEntryDto {
  @ApiProperty({ enum: ['LOP', 'REVISION', 'MANUAL'] })
  @IsIn(['LOP', 'REVISION', 'MANUAL'])
  type!: 'LOP' | 'REVISION' | 'MANUAL';

  @ApiProperty() @IsInt() @Min(1) @Max(12) month!: number;
  @ApiProperty() @IsInt() @Min(2000) @Max(2100) year!: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0.5) @Max(31) days?: number;
  @ApiProperty() @IsNumber() @Min(0) amount!: number;
  @ApiProperty() @IsNumber() @Min(0) pf!: number;
  @ApiProperty() @IsNumber() @Min(0) pfEmployer!: number;
  @ApiProperty() @IsNumber() @Min(0) pfCharges!: number;
  @ApiProperty() @IsNumber() @Min(0) esi!: number;
  @ApiProperty() @IsNumber() @Min(0) esiEmployer!: number;
}

export class SaveArrearLinesDto {
  @ApiProperty({ type: [ArrearEntryDto] })
  @IsArray()
  @ArrayMaxSize(36)
  @ValidateNested({ each: true })
  @Type(() => ArrearEntryDto)
  entries!: ArrearEntryDto[];

  // This month's income tax, when HR fixes it; left out, it is spread over the months left.
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) tds?: number;

  @ApiProperty() @IsString() @MinLength(5) @MaxLength(500) reason!: string;
}
