// Purpose: tells the mobile app the newest version in each store, so an older app can show an "Update available" banner.
// Responsibilities: GET /app-version (no sign-in needed) reads the Control Panel settings mobile.latest_version_* and
//   mobile.store_url_*; a blank version or link means "no banner" for that platform.
// Important: read-only and public: version numbers and store links are not private. Nothing here forces an update.
import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';

const KEYS = ['mobile.latest_version_android', 'mobile.latest_version_ios', 'mobile.store_url_android', 'mobile.store_url_ios'];

@ApiTags('app-version')
@Controller('app-version')
export class AppVersionController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get()
  async latest() {
    const rows = await this.prisma.ccSetting.findMany({ where: { key: { in: KEYS } }, select: { key: true, value: true } });
    const get = (key: string) => {
      const v = rows.find((r) => r.key === key)?.value;
      return typeof v === 'string' && v.trim() ? v.trim() : null;
    };
    return {
      android: { latestVersion: get('mobile.latest_version_android'), storeUrl: get('mobile.store_url_android') },
      ios: { latestVersion: get('mobile.latest_version_ios'), storeUrl: get('mobile.store_url_ios') },
    };
  }
}
