// Purpose: after each backend update, re-check the current and previous month's attendance of every company once, so days
//   judged by older rules (late / early-out / status) are corrected without anyone re-saving settings.
// Important: runs once per build (marker in cc_settings), in the background a little after start-up; months whose payroll is
//   locked or paid are left as they are (rederiveCurrentMonth). Quiet: no notifications.
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { AttendanceService } from './attendance.service';

const MARKER_KEY = 'system.attendanceRecheckBuild';
const START_DELAY_MS = 30_000;

@Injectable()
export class AttendanceRecheckOnStartService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AttendanceRecheckOnStartService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void this.runOncePerBuild(), START_DELAY_MS).unref();
  }

  // The build is identified by its newest compiled file: any code change in a deploy rewrites at least one.
  private buildId(): string {
    let newest = 0;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.js')) newest = Math.max(newest, statSync(path).mtimeMs);
      }
    };
    try {
      walk(join(__dirname, '..'));
    } catch {
      return 'unknown';
    }
    return String(Math.round(newest));
  }

  async runOncePerBuild(): Promise<void> {
    try {
      const build = this.buildId();
      const marker = await this.prisma.ccSetting.findUnique({ where: { key: MARKER_KEY } });
      if (marker?.value === build) return;
      // Written first, so a second instance or a restart of the same build does not run it again.
      await this.prisma.ccSetting.upsert({
        where: { key: MARKER_KEY },
        create: { key: MARKER_KEY, value: build, type: 'string', restricted: true, description: 'Build whose start-up attendance re-check has run.' },
        update: { value: build },
      });
      const orgs = await this.prisma.organization.findMany({ select: { id: true } });
      let updated = 0;
      for (const org of orgs) {
        updated += (await this.attendanceService.recheckOrganization(org.id, null)).updated;
      }
      this.logger.log(`Start-up attendance re-check done: ${updated} day(s) corrected across ${orgs.length} organization(s).`);
    } catch (err) {
      this.logger.error(`Start-up attendance re-check failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}
