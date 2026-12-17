// Purpose: the endpoints the on-site biometric sync agent calls (Case B), and the HR/Admin endpoints that configure it.
// Important: the agent routes are @Public() (no JWT) and authenticated by AgentKeyGuard's x-agent-key header instead,
//   the same model as the Face API webhook. The admin routes use the normal JWT + roles.
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseBoolPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { Role, type BiometricAgent, type User } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import {
  AGENT_KEY_HEADER,
  AgentKeyGuard,
  CurrentAgent,
} from './agent-key.guard';
import { ACTIVATE_THROTTLE_LIMIT } from './biometric-sync.constants';
import {
  ActivateBiometricAgentDto,
  BiometricDiscoveryDto,
  BiometricPunchBatchDto,
  BiometricSyncReportDto,
  CreateBiometricMappingDto,
  UpdateBiometricSyncSettingsDto,
} from './biometric-sync.dto';
import { BiometricSyncService } from './biometric-sync.service';

type Caller = Omit<User, 'password'>;

@ApiTags('biometric-sync')
@ApiHeader({ name: AGENT_KEY_HEADER, required: true })
@Public()
@UseGuards(AgentKeyGuard)
@Controller('biometric-sync')
export class BiometricSyncAgentController {
  constructor(private readonly sync: BiometricSyncService) {}

  @Get('config')
  config(@CurrentAgent() agent: BiometricAgent) {
    return this.sync.getAgentConfig(agent);
  }

  @Post('punches')
  @HttpCode(200)
  punches(
    @CurrentAgent() agent: BiometricAgent,
    @Body() dto: BiometricPunchBatchDto,
  ) {
    return this.sync.ingest(agent, dto);
  }

  /** The view's columns and a few rows, found by the agent's setup page: fills the Control Panel's mapping dropdowns. */
  @Post('discovery')
  @HttpCode(200)
  discovery(
    @CurrentAgent() agent: BiometricAgent,
    @Body() dto: BiometricDiscoveryDto,
  ) {
    return this.sync.recordDiscovery(agent, dto);
  }

  @Post('report')
  @HttpCode(200)
  report(
    @CurrentAgent() agent: BiometricAgent,
    @Body() dto: BiometricSyncReportDto,
  ) {
    return this.sync.report(agent, dto);
  }
}

// The one agent route with no key yet: it trades a one-time activation code for the key. Kept in its own controller
// so AgentKeyGuard does not apply, and throttled hard per IP.
@ApiTags('biometric-sync')
@Public()
@Controller('biometric-sync')
export class BiometricSyncActivationController {
  constructor(private readonly sync: BiometricSyncService) {}

  @Post('activate')
  @HttpCode(200)
  @Throttle({ default: { limit: ACTIVATE_THROTTLE_LIMIT, ttl: 60_000 } })
  activate(@Body() dto: ActivateBiometricAgentDto, @Req() req: Request) {
    return this.sync.activate(dto, req.ip);
  }
}

@ApiTags('biometric-sync')
@ApiBearerAuth('access-token')
@UseGuards(RolesGuard)
@Controller('biometric-sync/admin')
export class BiometricSyncAdminController {
  constructor(private readonly sync: BiometricSyncService) {}

  @Get('status')
  @Roles(Role.ADMIN, Role.HR)
  status(@CurrentUser() caller: Caller) {
    return this.sync.getStatus(caller.organizationId);
  }

  // Shown once: only its hash is kept. Rotating it stops the old key at once, so the agent's config.json must be updated.
  @Post('agent-key')
  @Roles(Role.ADMIN)
  issueKey(@CurrentUser() caller: Caller) {
    return this.sync.issueAgentKey(caller.organizationId, caller.id);
  }

  // Shown once, valid 24 hours, single use: typed on the client PC as `drect-agent activate <code>`.
  @Post('activation-code')
  @Roles(Role.ADMIN)
  activationCode(@CurrentUser() caller: Caller) {
    return this.sync.createActivationCode(caller.organizationId, caller.id);
  }

  @Patch('settings')
  @Roles(Role.ADMIN)
  updateSettings(
    @Body() dto: UpdateBiometricSyncSettingsDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.sync.updateSettings(caller.organizationId, dto, caller.id);
  }

  @Get('mappings')
  @Roles(Role.ADMIN, Role.HR)
  listMappings(@CurrentUser() caller: Caller) {
    return this.sync.listMappings(caller.organizationId);
  }

  @Post('mappings')
  @Roles(Role.ADMIN, Role.HR)
  createMapping(
    @Body() dto: CreateBiometricMappingDto,
    @CurrentUser() caller: Caller,
  ) {
    return this.sync.createMapping(caller.organizationId, dto, caller.id);
  }

  @Delete('mappings/:id')
  @Roles(Role.ADMIN, Role.HR)
  deleteMapping(@Param('id') id: string, @CurrentUser() caller: Caller) {
    return this.sync.deleteMapping(caller.organizationId, id, caller.id);
  }

  @Get('unmapped')
  @Roles(Role.ADMIN, Role.HR)
  unmapped(@CurrentUser() caller: Caller) {
    return this.sync.listUnmapped(caller.organizationId);
  }

  @Get('rejected')
  @Roles(Role.ADMIN, Role.HR)
  rejected(@CurrentUser() caller: Caller) {
    return this.sync.listRejected(caller.organizationId);
  }

  @Post('reprocess')
  @HttpCode(200)
  @Roles(Role.ADMIN, Role.HR)
  reprocess(
    @CurrentUser() caller: Caller,
    @Query('includeRejected', new ParseBoolPipe({ optional: true }))
    includeRejected?: boolean,
  ) {
    return this.sync.reprocess(caller.organizationId, includeRejected ?? false);
  }
}
