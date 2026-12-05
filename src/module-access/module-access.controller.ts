// Purpose: GET /modules - tells the web and mobile apps which modules are switched off for the signed-in user's company,
// so they can hide those menus instead of showing screens that would be refused.
import { Controller, Get, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { User } from '@prisma/client';
import { ModuleAccessService } from './module-access.service';

@ApiTags('modules')
@Controller('modules')
export class ModuleAccessController {
  constructor(private readonly access: ModuleAccessService) {}

  @Get()
  async modules(@Req() req: Request) {
    const user = req.user as User;
    const hidden = await this.access.hiddenFeatures(user.organizationId);
    return {
      hiddenWeb: hidden.web,
      hiddenApp: hidden.app,
      disabled: [...(await this.access.disabledFor(user.organizationId))],
      wfhAllowed: await this.access.wfhAllowedByPlatform(user.organizationId),
      compOffAllowed: await this.access.compOffAllowedByPlatform(user.organizationId),
      // Opt-in features switched on for this company (sister companies: company names and employee ID series).
      sisterCompanies: await this.access.featureEnabledFor(user.organizationId, 'feature.sister_companies'),
      // Our branding is hidden in the apps (a paid option, switched on per company in the Control Panel).
      // Live tracking of field employees (a paid / opt-in feature, switched on per company in the Control Panel).
      fieldTracking: await this.access.featureEnabledFor(user.organizationId, 'feature.field_tracking'),
      customFields: await this.access.featureEnabledFor(user.organizationId, 'feature.custom_fields'),
      whiteLabel: await this.access.featureEnabledFor(user.organizationId, 'feature.white_label'),
    };
  }
}
