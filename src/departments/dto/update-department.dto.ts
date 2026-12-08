import { IsTimeOfDay, NoMarkup } from '../../common/decorators/no-markup.decorator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export class UpdateDepartmentDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @NoMarkup('Name')
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @NoMarkup('Description')
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsTimeOfDay('Shift start time')
  shiftStartTime?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsTimeOfDay('Shift end time')
  shiftEndTime?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  lateInThresholdMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  earlyOutThresholdMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  minHoursForPresent?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  minHoursForHalfDay?: number;

  @ApiPropertyOptional({ description: 'Unpaid break, in minutes' })
  @IsOptional()
  @IsInt()
  @Min(1)
  breakMinutes?: number;

  @ApiPropertyOptional({
    type: [Number],
    description: '0=Sunday ... 6=Saturday',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weeklyOffs?: number[];

  @ApiPropertyOptional({
    description:
      'True for a shift that starts on one calendar day and ends on the next (e.g. 22:00-06:00).',
  })
  @IsOptional()
  @IsBoolean()
  crossesMidnight?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'null clears the assigned geo-fence' })
  @IsOptional()
  @IsUUID()
  workLocationId?: string | null;

  // Left out keeps the current schedule; it cannot be cleared. A new id copies that schedule's hours, working days,
  // off pattern and break minutes onto this department, same as assigning from the Work Schedules page.
  @ApiPropertyOptional()
  @ValidateIf((o: UpdateDepartmentDto) => o.workScheduleId !== undefined)
  @IsUUID('all', { message: 'Select a work schedule for the department.' })
  workScheduleId?: string;
}
