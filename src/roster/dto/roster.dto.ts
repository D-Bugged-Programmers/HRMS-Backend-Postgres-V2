import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

export class RosterRangeQueryDto {
  @ApiProperty({ example: '2027-01-04' }) @IsValidCalendarDateString() from!: string;
  @ApiProperty({ example: '2027-01-10' }) @IsValidCalendarDateString() to!: string;
  @ApiPropertyOptional({ description: 'One person (managers, HR and Admin only)' }) @IsOptional() @IsString() @MaxLength(64) employeeId?: string;
}

export class RosterEntryDto {
  @ApiProperty() @IsString() @MaxLength(64) employeeId!: string;
  @ApiProperty({ example: '2027-01-04' }) @IsValidCalendarDateString() date!: string;
  @ApiProperty({ enum: ['SHIFT', 'DAY_OFF'] }) @IsIn(['SHIFT', 'DAY_OFF']) kind!: 'SHIFT' | 'DAY_OFF';
  @ApiPropertyOptional({ description: 'The shift\'s name, e.g. "Morning"' }) @IsOptional() @IsString() @MaxLength(60) label?: string;
  @ApiPropertyOptional({ example: '09:00' }) @IsOptional() @IsString() @MaxLength(5) startTime?: string;
  @ApiPropertyOptional({ example: '18:00' }) @IsOptional() @IsString() @MaxLength(5) endTime?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(480) breakMinutes?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) note?: string;
}

export class SaveRosterDto {
  @ApiProperty({ type: [RosterEntryDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200)
  @ValidateNested({ each: true }) @Type(() => RosterEntryDto)
  entries!: RosterEntryDto[];
}

export class PublishRosterDto {
  @ApiProperty() @IsValidCalendarDateString() from!: string;
  @ApiProperty() @IsValidCalendarDateString() to!: string;
  @ApiPropertyOptional({ description: 'Only these people; omitted = everyone in your scope' }) @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) employeeIds?: string[];
}

export class ClearRosterQueryDto {
  @ApiProperty() @IsString() @MaxLength(64) employeeId!: string;
  @ApiProperty() @IsValidCalendarDateString() date!: string;
}
