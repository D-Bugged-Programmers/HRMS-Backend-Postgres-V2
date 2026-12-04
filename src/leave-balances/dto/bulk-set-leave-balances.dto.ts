import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsOptional } from 'class-validator';

export class BulkSetLeaveBalancesDto {
  @ApiProperty({ description: 'One line per employee and leave type: { employeeId (code), leaveType (name or code), balance, reason? }' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  rows!: Record<string, unknown>[];

  @ApiPropertyOptional({ description: 'true = only check, change nothing' })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
