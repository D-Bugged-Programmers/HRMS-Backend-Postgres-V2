// Purpose: tells the mobile app which versions are current and whether the platform is in maintenance, before sign-in.
// Responsibilities: GET /app-version (no sign-in needed) reads the Control Panel settings mobile.latest_version_* (offer an
//   update), mobile.min_version_* (force an update) and mobile.store_url_*, plus the maintenance switch and message.
// Important: read-only and public: versions, store links and the maintenance notice are not private. A valid Bearer token
//   is optional: when present and the account is on the maintenance allowlist, maintenance.bypass is true so that account
//   keeps working. The fields older apps read (latestVersion, storeUrl) are unchanged.
import { Controller, Get, Headers } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { MaintenanceService } from '../maintenance/maintenance.service';

const KEYS = [
  'mobile.latest_version_android',
  'mobile.latest_version_ios',
  'mobile.min_version_android',
  'mobile.min_version_ios',
  'mobile.store_url_android',
  'mobile.store_url_ios',
];

@ApiTags('app-version')
@Controller('app-version')
export class AppVersionController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly maintenance: MaintenanceService,
    private readonly jwt: JwtService,
  ) {}

  @Public()
  @Get()
  async latest(@Headers('authorization') authorization?: string) {
    const [rows, state] = await Promise.all([
      this.prisma.ccSetting.findMany({
        where: { key: { in: KEYS } },
        select: { key: true, value: true },
      }),
      this.maintenance.state(),
    ]);
    const get = (key: string) => {
      const v = rows.find((r) => r.key === key)?.value;
      return typeof v === 'string' && v.trim() ? v.trim() : null;
    };
    const bypass = state.enabled
      ? MaintenanceService.bypasses(
          state,
          await this.signedInEmail(authorization),
        )
      : false;
    return {
      android: {
        latestVersion: get('mobile.latest_version_android'),
        minVersion: get('mobile.min_version_android'),
        storeUrl: get('mobile.store_url_android'),
      },
      ios: {
        latestVersion: get('mobile.latest_version_ios'),
        minVersion: get('mobile.min_version_ios'),
        storeUrl: get('mobile.store_url_ios'),
      },
      maintenance: {
        enabled: state.enabled,
        message: state.enabled ? state.message : null,
        bypass,
      },
    };
  }

  /** The email of the account behind a valid access token, or null. Never throws: the token is optional here. */
  private async signedInEmail(authorization?: string): Promise<string | null> {
    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice(7).trim()
      : '';
    const secret = process.env.JWT_ACCESS_SECRET;
    if (!token || !secret) return null;
    try {
      const payload = await this.jwt.verifyAsync<{ sub?: string }>(token, {
        secret,
      });
      if (!payload?.sub) return null;
      const user = await this.prisma.user.findFirst({
        where: { id: payload.sub, isActive: true },
        select: { email: true },
      });
      return user?.email ?? null;
    } catch {
      return null;
    }
  }
}
