// Purpose: while the Control Panel's maintenance mode is on, refuses signed-in HRMS requests with 503 { code: 'MAINTENANCE' }.
// Important: runs after JwtAuthGuard (needs req.user). Public routes and Control Center routes have no HRMS user, so they
//   pass; sign-in itself is refused in AuthService.login. /auth/* stays open so sessions can still refresh and sign out.
//   This also covers older app builds that do not know about maintenance and the web app.
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type { User } from '@prisma/client';
import { MaintenanceService } from './maintenance.service';

@Injectable()
export class MaintenanceGuard implements CanActivate {
  constructor(private readonly maintenance: MaintenanceService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const user = req.user as User | undefined;
    if (!user) return true;
    if (req.path?.startsWith('/auth/')) return true;
    await this.maintenance.assertOpenFor(user.email);
    return true;
  }
}
