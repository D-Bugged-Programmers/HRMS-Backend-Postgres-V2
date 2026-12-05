import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class DeleteRecordDto {
  @ApiProperty({ description: 'Why the record is being deleted.' })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;

  @ApiProperty({ description: "The employee's ID, typed to confirm." })
  @IsString()
  @MaxLength(50)
  confirmEmployeeId!: string;
}
