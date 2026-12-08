import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { IsValidCalendarDateString } from '../../common/is-valid-calendar-date.validator';

export class RequestRegularizationDto {
  @ApiProperty({ description: 'YYYY-MM-DD, must not be in the future' })
  @IsValidCalendarDateString()
  date!: string;

  @ApiProperty()
  @IsNotEmpty({ message: 'Enter the In time.' })
  @IsISO8601()
  requestedInTime!: string;

  @ApiProperty()
  @IsNotEmpty({ message: 'Enter the Out time.' })
  @IsISO8601()
  requestedOutTime!: string;

  @ApiProperty()
  @IsNotEmpty()
  @IsString()
  reason!: string;

  @ApiPropertyOptional({
    description:
      'Optional supporting document: the relativeKey returned by POST /files/upload/documents (JPEG, PNG or PDF).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  evidenceUrl?: string;
}
