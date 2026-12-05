// Purpose: Exposes versioned CRUD for statutory compliance config (PF/ESI/PT/etc. rules) by module and effective date.
// Responsibilities: Validates the module param/DTOs and delegates all logic to StatutoryConfigService.
// Important: Deliberately ADMIN-only (not the usual ADMIN/HR payroll-config split) — enabling a statutory module is an org-level compliance decision.
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, StatutoryModule, User } from '@prisma/client';
import { StatutoryConfigService } from './statutory-config.service';
import { StatutorySourceMonitorService } from './statutory-source-monitor.service';
import { ApplyStatutorySetupDto } from './dto/apply-statutory-setup.dto';
import { CreateStatutoryConfigVersionDto } from './dto/create-statutory-config-version.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

type Caller = Omit<User, 'password'>;

// Deliberately ADMIN-only, not the usual [ADMIN, HR] payroll-config
// collapse — the original release's comment is explicit: enabling a statutory
// module is an org-level compliance decision, not a routine payroll-admin
// task.
@ApiTags('statutory-config')
@ApiBearerAuth('access-token')
@Controller('statutory-config')
@Roles(Role.ADMIN)
@UseGuards(RolesGuard)
export class StatutoryConfigController {
  constructor(
    private readonly statutoryConfigService: StatutoryConfigService,
    private readonly sourceMonitor: StatutorySourceMonitorService,
  ) {}

  // Latest automatic check of the official pages the statutory notes cite. Declared before ':module' so it is not
  // read as a module name.
  @Get('source-checks')
  getSourceChecks() {
    return this.sourceMonitor.getResults();
  }

  // Headcount against the ten-employee line at which an establishment is generally covered by the Payment of
  // Gratuity Act - lets the Gratuity settings warn when "not covered" is picked for a larger organisation.
  @Get('gratuity-coverage-hint')
  gratuityCoverageHint(@CurrentUser() caller: Caller) {
    return this.statutoryConfigService.gratuityCoverageHint(
      caller.organizationId,
    );
  }

  // Which statutory items are on today, for hiding the ones that are off. Every signed-in role (declared before ':module').
  @Get('enabled')
  @Roles(Role.ADMIN, Role.HR, Role.MANAGER, Role.EMPLOYEE)
  enabled(@CurrentUser() caller: Caller) {
    return this.statutoryConfigService.enabledToday(caller.organizationId);
  }

  // Guided setup. Declared before ':module' routes so 'setup' is not read as a module name.
  // Tab-bar dots: which rules are in force today and which have a change scheduled (declared before ':module' so it is not read as one).
  @Get('summary')
  summary(@CurrentUser() caller: Caller) {
    return this.statutoryConfigService.getSummary(caller.organizationId);
  }

  @Get('setup/status')
  setupStatus(@CurrentUser() caller: Caller) {
    return this.statutoryConfigService.getSetupStatus(caller.organizationId);
  }

  @Post('setup')
  applySetup(
    @Body() dto: ApplyStatutorySetupDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.statutoryConfigService.applySetup(
      dto,
      caller.id,
      caller.organizationId,
    );
  }

  @Get(':module')
  getHistory(@Param('module') module: string, @CurrentUser() caller: Caller) {
    const parsed = this.assertKnownModule(module);
    return this.statutoryConfigService.getHistory(
      parsed,
      caller.organizationId,
    );
  }

  @Get(':module/effective')
  getEffective(
    @Param('module') module: string,
    @Query('date') date: string | undefined,
    @CurrentUser() caller: Caller,
  ) {
    const parsed = this.assertKnownModule(module);
    return this.statutoryConfigService.getEffective(
      parsed,
      date,
      caller.organizationId,
    );
  }

  @Get(':module/history-missing')
  missingHistory(@Param('module') module: string, @CurrentUser() caller: Caller) {
    return this.statutoryConfigService.missingHistory(this.assertKnownModule(module), caller.organizationId);
  }

  @Post(':module/history')
  addHistory(@Param('module') module: string, @CurrentUser() caller: Caller) {
    return this.statutoryConfigService.addHistory(this.assertKnownModule(module), caller.id, caller.organizationId);
  }

  @Post(':module')
  create(
    @Param('module') module: string,
    @Body() dto: CreateStatutoryConfigVersionDto,
    @CurrentUser() caller: Caller,
  ) {
    const parsed = this.assertKnownModule(module);
    return this.statutoryConfigService.create(
      parsed,
      dto,
      caller.id,
      caller.organizationId,
    );
  }

  @Delete(':module/:id')
  remove(
    @Param('module') module: string,
    @Param('id') id: string,
    @CurrentUser() caller: Caller,
  ) {
    const parsed = this.assertKnownModule(module);
    return this.statutoryConfigService.remove(
      parsed,
      id,
      caller.organizationId,
    );
  }

  private assertKnownModule(module: string): StatutoryModule {
    const upper = module.toUpperCase();
    if (!Object.values(StatutoryModule).includes(upper as StatutoryModule)) {
      throw new BadRequestException(`Unknown statutory module: ${module}.`);
    }
    return upper as StatutoryModule;
  }
}
