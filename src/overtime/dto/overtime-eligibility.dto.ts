import { ApiProperty } from '@nestjs/swagger';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

export class OvertimeEligibilityQueryDto {
  @ApiProperty({ example: '2026-08-14' })
  @IsValidCalendarDateString()
  date!: string;
}
