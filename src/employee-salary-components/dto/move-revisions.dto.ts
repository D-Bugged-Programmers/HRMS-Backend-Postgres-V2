// Purpose: Request body for moving every employee's salary revision that starts on one date to another date in one go.
import { ApiProperty } from '@nestjs/swagger';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

export class MoveRevisionsDto {
  @ApiProperty({ description: 'Date (YYYY-MM-DD) the revisions currently start on' })
  @IsValidCalendarDateString()
  effectiveFrom!: string;

  @ApiProperty({ description: 'Date (YYYY-MM-DD) to move them to' })
  @IsValidCalendarDateString()
  newEffectiveFrom!: string;
}
