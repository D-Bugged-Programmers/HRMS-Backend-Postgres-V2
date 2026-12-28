// Purpose: safety net for biometric sync. Every 30 minutes: report agents that went silent (server off, service stopped,
//   SQL password changed: an agent fails without anyone noticing otherwise), and finish punches left unprocessed.
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { AGENT_STALE_HOURS } from './biometric-sync.constants';
import { BiometricSyncService } from './biometric-sync.service';

@Injectable()
export class BiometricMonitorService {
  private readonly logger = new Logger(BiometricMonitorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: BiometricSyncService,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES)
  async run() {
    try {
      await this.reportSilentAgents();
      await this.sync.sweepPending();
    } catch (e) {
      this.logger.error(`Biometric monitor failed: ${(e as Error).message}`);
    }
  }

  private async reportSilentAgents() {
    const cutoff = new Date(Date.now() - AGENT_STALE_HOURS * 3_600_000);
    const silent = await this.prisma.biometricAgent.findMany({
      where: {
        enabled: true,
        createdAt: { lt: cutoff },
        organization: { isActive: true },
        OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: cutoff } }],
      },
      select: { organizationId: true, lastSeenAt: true },
    });
    for (const a of silent) {
      this.logger.warn(
        `Biometric agent silent for ${AGENT_STALE_HOURS}h+: org=${a.organizationId} lastSeen=${a.lastSeenAt?.toISOString() ?? 'never'}`,
      );
    }
  }
}
