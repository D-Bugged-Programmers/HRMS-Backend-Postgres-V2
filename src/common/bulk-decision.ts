// Purpose: many approve / reject decisions in one request ("Approve selected"), so a large selection does not run into the
// per-minute request limit. Each one goes through the same service call as a single decision, so the same checks and records
// apply; one that is refused is reported and the rest still go through.
import { HttpException, Logger } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class BulkDecisionDto {
  @ApiProperty({ type: [String], maxItems: 200 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  ids!: string[];

  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] })
  @IsIn(['APPROVED', 'REJECTED'])
  decision!: 'APPROVED' | 'REJECTED';

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comments?: string;
}

export async function runBulk(ids: string[], decide: (id: string) => Promise<unknown>) {
  const failed: { id: string; reason: string }[] = [];
  // One after another: decisions about the same person (balances, payroll) must not race each other.
  for (const id of ids) {
    try {
      await decide(id);
    } catch (err) {
      if (!(err instanceof HttpException)) new Logger('BulkDecision').error(err);
      failed.push({ id, reason: err instanceof HttpException ? err.message : 'could not be decided' });
    }
  }
  return { done: ids.length - failed.length, failed };
}
