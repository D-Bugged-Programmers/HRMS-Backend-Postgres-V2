import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsISO8601,
  IsLatitude,
  IsLongitude,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';

export class ManualPunchDto {
  @ApiProperty({ description: 'Employee UUID (User.id), not the human code' })
  @IsNotEmpty()
  @IsUUID()
  employeeId!: string;

  @ApiProperty({ description: 'ISO 8601 check-in time' })
  @IsNotEmpty()
  @IsISO8601()
  punchTime!: string;

  @ApiProperty({
    description:
      'ISO 8601 check-out time, recorded as a second punch in the same request. Must be after punchTime (the check-in) ' +
      'and fall in the same shift day.',
  })
  @IsNotEmpty()
  @IsISO8601()
  outPunchTime!: string;

  @ApiPropertyOptional({ description: 'Record this day as a Half Day' })
  @IsOptional()
  @IsBoolean()
  halfDay?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  location?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsLatitude()
  latitude?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsLongitude()
  longitude?: number;
}
