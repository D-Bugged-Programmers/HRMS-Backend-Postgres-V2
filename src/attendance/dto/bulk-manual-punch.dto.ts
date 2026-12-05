import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

// One day: either an In/Out that is the same for every employee in the request, or just the date, in which case each
// employee's own shift timings are used.
export class BulkManualPunchTimesDto {
  @ApiPropertyOptional({ description: "YYYY-MM-DD; use each employee's shift timings for this day" })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @ApiPropertyOptional({ description: 'ISO 8601 check-in (required without date)' })
  @ValidateIf((o: BulkManualPunchTimesDto) => !o.date)
  @IsNotEmpty()
  @IsISO8601()
  punchTime?: string;

  @ApiPropertyOptional({ description: 'ISO 8601 check-out, after punchTime and in the same shift day' })
  @ValidateIf((o: BulkManualPunchTimesDto) => !o.date)
  @IsNotEmpty()
  @IsISO8601()
  outPunchTime?: string;

  @ApiPropertyOptional({ description: 'Record this day as a Half Day' })
  @IsOptional()
  @IsBoolean()
  halfDay?: boolean;
}

export class BulkManualPunchDto {
  @ApiProperty({ type: [String], description: 'Employee UUIDs (User.id)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  employeeIds!: string[];

  @ApiProperty({ type: [BulkManualPunchTimesDto], description: 'One entry per day' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(31)
  @ValidateNested({ each: true })
  @Type(() => BulkManualPunchTimesDto)
  punches!: BulkManualPunchTimesDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  location?: string;
}
