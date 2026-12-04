import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, User } from '@prisma/client';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { LeaveBalanceAdjustmentService } from './leave-balance-adjustment.service';
import { LeaveBalanceService } from './leave-balance.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AdjustLeaveBalanceDto } from './dto/adjust-leave-balance.dto';
import { BulkSetLeaveBalancesDto } from './dto/bulk-set-leave-balances.dto';

type Caller = Omit<User, 'password'>;

@ApiTags('leave-balances')
@ApiBearerAuth('access-token')
@Controller('leave-balances')
export class LeaveBalancesController {
  constructor(
    private readonly adjustment: LeaveBalanceAdjustmentService,
    private readonly balances: LeaveBalanceService,
    private readonly auditLogService: AuditLogService,
  ) {}

  // Re-check balances: this year's balances follow the leave types as they are now (see LeaveBalanceService.recheckAll).
  @Post('recheck')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  async recheck(@CurrentUser() caller: Caller) {
    const result = await this.balances.recheckAll(caller.organizationId);
    await this.auditLogService.log({
      actorId: caller.id,
      action: 'LEAVE_BALANCES_RECHECKED',
      module: 'LEAVE',
      organizationId: caller.organizationId,
      details: { added: result.added, removed: result.removed, keptInUse: result.keptInUse, creditsFixed: result.creditsFixed, types: result.types },
    });
    return result;
  }

  // Excel upload of balances: each line sets one balance to the given number (dryRun = check only). HR/Admin only.
  @Post('bulk')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  bulk(@Body() dto: BulkSetLeaveBalancesDto, @CurrentUser() caller: Caller) {
    return this.adjustment.bulkSet(dto, caller, caller.organizationId);
  }

  // Manual correction of one balance, with a mandatory reason; audited. HR/Admin only.
  @Post('adjust')
  @Roles(Role.ADMIN, Role.HR)
  @UseGuards(RolesGuard)
  adjust(@Body() dto: AdjustLeaveBalanceDto, @CurrentUser() caller: Caller) {
    return this.adjustment.adjust(dto, caller, caller.organizationId);
  }
}
