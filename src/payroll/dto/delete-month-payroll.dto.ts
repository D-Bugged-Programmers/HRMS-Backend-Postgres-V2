import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';
import { DeletePayrollDto } from './delete-payroll.dto';

/** Body of POST /payroll/delete-month - which month's not-yet-locked regular runs to delete. */
export class DeleteMonthPayrollDto extends DeletePayrollDto {
  @ApiProperty({ minimum: 1, maximum: 12 })
  @IsInt()
  @Min(1)
  @Max(12)
  month!: number;

  @ApiProperty()
  @IsInt()
  @Min(2000)
  @Max(2100)
  year!: number;
}
