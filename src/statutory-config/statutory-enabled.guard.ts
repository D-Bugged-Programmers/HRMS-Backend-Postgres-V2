// Purpose: refuses a statutory report or return file while its item is switched off today (Statutory Configuration), so a
//   switched-off compliance is not reachable by calling the API directly.
// Important: past payslips are not affected; they keep what was actually deducted.
import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PRISMA_CLIENT, type ExtendedPrismaClient } from '../prisma/prisma.module';
import { statutorySwitchesToday, type StatutorySwitches } from './statutory-switches';

const REQUIRES_STATUTORY = 'requiresStatutory';
export const RequiresStatutory = (key: keyof StatutorySwitches) => SetMetadata(REQUIRES_STATUTORY, key);

@Injectable()
export class StatutoryEnabledGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(PRISMA_CLIENT) private readonly prisma: ExtendedPrismaClient,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const key = this.reflector.get<keyof StatutorySwitches | undefined>(REQUIRES_STATUTORY, context.getHandler());
    if (!key) return true;
    const { user } = context.switchToHttp().getRequest<{ user: { organizationId: string } }>();
    const switches = await statutorySwitchesToday(this.prisma, user.organizationId);
    if (!switches[key]) throw new ForbiddenException('This is switched off in Statutory Configuration.');
    return true;
  }
}
