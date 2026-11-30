import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class ReviewOvertimeDto {
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] })
  @IsIn(['APPROVED', 'REJECTED'])
  status!: 'APPROVED' | 'REJECTED';

  @ApiPropertyOptional({
    description:
      'Weekend/holiday work only: how it is compensated (a key from GET /overtime/compensation-options). Omitted = the organisation default, or the hourly rate when none is set.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  compensationKey?: string;

  @ApiPropertyOptional({ maxLength: 1000, description: 'Why it was decided this way; shown to the employee.' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comments?: string;

  @ApiPropertyOptional({
    description:
      'Approving only: the hours to approve instead of the requested ones, after seeing the punches. Up to the rule set\'s approver limit per day (else its daily cap).',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.25)
  @Max(24)
  hours?: number;
}
