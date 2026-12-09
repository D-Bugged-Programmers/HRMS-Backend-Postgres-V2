// Purpose: What the loader polls while a bulk upload runs. Returns zeros when there is nothing to report.
import { Controller, Get, Param } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { readProgress } from './common/bulk-progress';
import { CurrentUser } from './common/decorators/current-user.decorator';

@Controller('bulk-progress')
export class BulkProgressController {
  // Polled once a second during an upload, so it must not use up the caller's request allowance.
  @SkipThrottle()
  @Get(':id')
  read(@Param('id') id: string, @CurrentUser() user: { id: string }) {
    return readProgress(user.id, id);
  }
}
