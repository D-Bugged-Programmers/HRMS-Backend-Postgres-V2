// Purpose: Exposes the full offboarding workflow — initiate, checklist, exit interview, settlement link, complete/cancel.
// Responsibilities: Validates DTOs and delegates all logic to OffboardingService.
// Important: [ADMIN, HR] applies to every endpoint at the controller level — unlike most modules, there is no self-service path.
import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, User } from '@prisma/client';
import { OffboardingService } from './offboarding.service';
import { OffboardingAutomationService } from './offboarding-automation.service';
import { UpdateLastWorkingDayDto } from './dto/update-last-working-day.dto';
import { InitiateOffboardingDto } from './dto/initiate-offboarding.dto';
import { UpdateChecklistDto } from './dto/update-checklist.dto';
import { UpdateChecklistOwnerDto } from './dto/update-checklist-owner.dto';
import { SubmitExitInterviewDto } from './dto/submit-exit-interview.dto';
import { LinkSettlementDto } from './dto/link-settlement.dto';
import { CompleteOffboardingDto } from './dto/complete-offboarding.dto';
import { ListOffboardingQueryDto } from './dto/list-offboarding-query.dto';
import { DeleteRecordDto } from '../settlements/dto/delete-record.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

import { CancelOffboardingDto } from './dto/cancel-offboarding.dto';
type Caller = Omit<User, 'password'>;

// The original release's whole router is authorize('hr_admin', 'administrator') —
// unlike every other module here, there's no self-service employee access
// at all, so the [ADMIN, HR] gate applies to every endpoint, not per-route.
@ApiTags('offboarding')
@ApiBearerAuth('access-token')
@Controller('offboarding')
@Roles(Role.ADMIN, Role.HR)
@UseGuards(RolesGuard)
export class OffboardingController {
  constructor(
    private readonly offboardingService: OffboardingService,
    private readonly exitAutomation: OffboardingAutomationService,
  ) {}

  @Get()
  findAll(
    @Query() query: ListOffboardingQueryDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.offboardingService.findAll(query, caller.organizationId);
  }

  // The one self-service route: the caller's own exit progress, with nothing HR-internal in it. Declared before
  // ':id' so 'mine' is not read as a case id; its own @Roles overrides the class's ADMIN/HR gate.
  @Get('mine')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER, Role.EMPLOYEE)
  @UseGuards(RolesGuard)
  findMine(@CurrentUser() caller: Caller) {
    return this.offboardingService.findMine(caller);
  }

  // The leaver fills in their own exit interview (ticks the checklist item). Before ':id' routes so 'mine' is not read as an id.
  @Post('mine/exit-interview')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER, Role.EMPLOYEE)
  @UseGuards(RolesGuard)
  submitMyExitInterview(@Body() dto: SubmitExitInterviewDto, @CurrentUser() caller: Caller) {
    return this.offboardingService.submitMyExitInterview(dto, caller);
  }

  // Exit tracker: open exits with days left, owners, overdue items and settlement state.
  @Get('overview')
  overview(@CurrentUser() caller: Caller) {
    return this.offboardingService.overview(caller.organizationId);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.offboardingService.findOne(id, caller.organizationId);
  }

  @Post()
  async initiate(@Body() dto: InitiateOffboardingDto, @CurrentUser() caller: Caller) {
    const created = await this.offboardingService.initiate(dto, caller, caller.organizationId);
    // The final settlement is estimated at once, so it can be seen from the first day of the exit.
    await this.exitAutomation.prepareProvisional(created.id, caller.organizationId);
    return created;
  }

  // Figures the final settlement of an open exit that has none yet; says why when it cannot.
  @Post(':id/fnf')
  async prepareFnf(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return { prepared: await this.exitAutomation.prepareForCase(id, caller.organizationId) };
  }

  @Patch(':id/checklist')
  updateChecklist(
    @Param('id') id: string,
    @Body() dto: UpdateChecklistDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.offboardingService.updateChecklist(
      id,
      dto,
      caller.organizationId,
    );
  }

  // Who owns a checklist item and by when (the owner is told, and reminded until it is done).
  @Patch(':id/checklist-owner')
  updateChecklistOwner(
    @Param('id') id: string,
    @Body() dto: UpdateChecklistOwnerDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.offboardingService.updateChecklistOwner(id, dto, caller.organizationId);
  }

  @Patch(':id/exit-interview')
  submitExitInterview(
    @Param('id') id: string,
    @Body() dto: SubmitExitInterviewDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.offboardingService.submitExitInterview(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  @Patch(':id/settlement')
  linkSettlement(
    @Param('id') id: string,
    @Body() dto: LinkSettlementDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.offboardingService.linkSettlement(
      id,
      dto,
      caller.organizationId,
    );
  }

  @Patch(':id/last-working-day')
  async updateLastWorkingDay(
    @Param('id') id: string,
    @Body() dto: UpdateLastWorkingDayDto,
    @CurrentUser() caller: Caller,
  ) {
    await this.offboardingService.updateLastWorkingDay(id, dto, caller, caller.organizationId);
    await this.exitAutomation.prepareProvisional(id, caller.organizationId);
    return this.offboardingService.findOne(id, caller.organizationId);
  }

  @Patch(':id/complete')
  complete(
    @Param('id') id: string,
    @Body() dto: CompleteOffboardingDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.offboardingService.complete(
      id,
      dto,
      caller,
      caller.organizationId,
    );
  }

  // Admin only: deletes the exit and its final settlement at any stage.
  @Post(':id/delete')
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  deleteCase(@Param('id') id: string, @Body() dto: DeleteRecordDto, @CurrentUser() caller: Caller) {
    return this.offboardingService.deleteCase(id, dto, caller, caller.organizationId);
  }

  @Patch(':id/cancel')
  cancel(@Param('id') id: string, @Body() dto: CancelOffboardingDto, @CurrentUser() caller: Caller) {
    return this.offboardingService.cancel(id, caller.organizationId, caller.id, dto.reason);
  }
}
