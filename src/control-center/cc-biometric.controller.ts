// Purpose: the Control Panel's Biometric tab: set up and watch a company's biometric sync agent (activation code,
//   schedule, column mapping, device-user mappings, runs) without a company Admin login.
// Important: @Public() only switches off the HRMS token guard; CcAuthGuard + CcPermissionGuard protect every route.
//   Changes are audited by CcAuditInterceptor, so the service is passed a null actor (no org audit row: AuditLog.actorId
//   must be a User). The company must exist; every call is scoped to it by organizationId.
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseBoolPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateBiometricMappingDto,
  UpdateBiometricSyncSettingsDto,
} from '../biometric-sync/biometric-sync.dto';
import { BiometricSyncService } from '../biometric-sync/biometric-sync.service';
import { CcAuthGuard } from './cc-auth.guard';
import { CcPermission, CcPermissionGuard } from './cc-permission.guard';

@ApiTags('control-center')
@Public()
@UseGuards(CcAuthGuard, CcPermissionGuard)
@Controller('api/v1')
export class CcBiometricController {
  constructor(
    private readonly sync: BiometricSyncService,
    private readonly prisma: PrismaService,
  ) {}

  private async org(id: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!org) throw new NotFoundException('Company not found.');
    return org.id;
  }

  /** Where the latest DrectAgent.exe can be downloaded (set when a new build is uploaded). */
  @Get('biometric/agent-download')
  @CcPermission('organizations:read')
  agentDownload() {
    return {
      url: process.env.BIOMETRIC_AGENT_DOWNLOAD_URL || null,
      version: process.env.BIOMETRIC_AGENT_VERSION || null,
    };
  }

  @Get('organizations/:id/biometric')
  @CcPermission('organizations:read')
  async status(@Param('id') id: string) {
    return this.sync.getStatus(await this.org(id));
  }

  /** Shown once, valid 24 hours, single use: pasted into the agent's setup page on the client PC. */
  @Post('organizations/:id/biometric/activation-code')
  @CcPermission('organizations:write')
  async activationCode(@Param('id') id: string) {
    return this.sync.createActivationCode(await this.org(id), null);
  }

  @Patch('organizations/:id/biometric/settings')
  @CcPermission('organizations:write')
  async settings(
    @Param('id') id: string,
    @Body() dto: UpdateBiometricSyncSettingsDto,
  ) {
    return this.sync.updateSettings(await this.org(id), dto, null);
  }

  @Get('organizations/:id/biometric/employees')
  @CcPermission('organizations:read')
  async employees(@Param('id') id: string, @Query('q') q?: string) {
    return this.sync.searchEmployees(await this.org(id), q);
  }

  @Get('organizations/:id/biometric/mappings')
  @CcPermission('organizations:read')
  async mappings(@Param('id') id: string) {
    return this.sync.listMappings(await this.org(id));
  }

  @Post('organizations/:id/biometric/mappings')
  @CcPermission('organizations:write')
  async createMapping(
    @Param('id') id: string,
    @Body() dto: CreateBiometricMappingDto,
  ) {
    return this.sync.createMapping(await this.org(id), dto, null);
  }

  @Delete('organizations/:id/biometric/mappings/:mappingId')
  @CcPermission('organizations:write')
  async deleteMapping(
    @Param('id') id: string,
    @Param('mappingId') mappingId: string,
  ) {
    return this.sync.deleteMapping(await this.org(id), mappingId, null);
  }

  @Get('organizations/:id/biometric/unmapped')
  @CcPermission('organizations:read')
  async unmapped(@Param('id') id: string) {
    return this.sync.listUnmapped(await this.org(id));
  }

  @Get('organizations/:id/biometric/rejected')
  @CcPermission('organizations:read')
  async rejected(@Param('id') id: string) {
    return this.sync.listRejected(await this.org(id));
  }

  @Post('organizations/:id/biometric/reprocess')
  @HttpCode(200)
  @CcPermission('organizations:write')
  async reprocess(
    @Param('id') id: string,
    @Query('includeRejected', new ParseBoolPipe({ optional: true }))
    includeRejected?: boolean,
  ) {
    return this.sync.reprocess(await this.org(id), includeRejected ?? false);
  }
}
