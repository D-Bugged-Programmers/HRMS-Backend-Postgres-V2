import { ApiProperty } from '@nestjs/swagger';
import { IsObject, IsUUID } from 'class-validator';

// "Check an employee" in the Leave Type form: does this person get the leave type as it is currently typed into the form
// (saved or not), and how much would they be credited?
export class CheckLeaveTypeEmployeeDto {
  @ApiProperty()
  @IsUUID()
  employeeId!: string;

  // The form's current values: allocation, quota, applicability, minimum / maximum service, rules.
  @ApiProperty({ type: 'object', additionalProperties: true })
  @IsObject()
  leaveType!: Record<string, unknown>;
}
