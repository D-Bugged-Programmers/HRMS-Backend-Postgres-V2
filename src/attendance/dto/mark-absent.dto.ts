import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

export class MarkAbsentDto {
  @ApiProperty({ type: [String], description: 'Employee UUIDs (User.id)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  employeeIds!: string[];

  @ApiProperty({ type: [String], example: ['2026-12-03'] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(31)
  @ArrayUnique()
  @IsValidCalendarDateString({ each: true })
  dates!: string[];

  @ApiProperty()
  @IsString()
  @MinLength(5, { message: 'Say why the day is being marked absent (at least 5 characters).' })
  @MaxLength(500)
  reason!: string;
}
