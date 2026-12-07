// Purpose: reads the Control Panel's maintenance switch, so the HRMS apps and API can be closed while work is under way.
// Responsibilities: platform.maintenance_mode (on/off), platform.maintenance_message (what users see) and
//   platform.maintenance_bypass_emails (HRMS accounts, e.g. the Super Admin's, that keep working during maintenance).
// Important: cached for 30 s so the global guard does not read the settings on every request. A failed read counts as
//   "not in maintenance" (fail open): a settings outage must never lock every company out.
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export const MAINTENANCE_CODE = 'MAINTENANCE';
export const DEFAULT_MAINTENANCE_MESSAGE =
  'We are doing some scheduled maintenance. Please try again in a little while.';
const KEYS = [
  'platform.maintenance_mode',
  'platform.maintenance_message',
  'platform.maintenance_bypass_emails',
];
const TTL_MS = 30_000;

export type MaintenanceState = {
  enabled: boolean;
  message: string;
  bypassEmails: Set<string>;
};

/** Turns the raw settings values into a state. Exported for tests. */
export function parseMaintenance(
  rows: { key: string; value: unknown }[],
): MaintenanceState {
  const raw = (k: string) => rows.find((r) => r.key === k)?.value;
  const mode = raw('platform.maintenance_mode');
  const message = raw('platform.maintenance_message');
  const emails = raw('platform.maintenance_bypass_emails');
  return {
    enabled: mode === true || mode === 'true',
    message:
      typeof message === 'string' && message.trim()
        ? message.trim()
        : DEFAULT_MAINTENANCE_MESSAGE,
    bypassEmails: new Set(
      (typeof emails === 'string' ? emails : '')
        .split(/[,;\s]+/)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}

@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);
  private cache: { at: number; state: MaintenanceState } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async state(): Promise<MaintenanceState> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS)
      return this.cache.state;
    let state: MaintenanceState = {
      enabled: false,
      message: DEFAULT_MAINTENANCE_MESSAGE,
      bypassEmails: new Set(),
    };
    try {
      const rows = await this.prisma.ccSetting.findMany({
        where: { key: { in: KEYS } },
        select: { key: true, value: true },
      });
      state = parseMaintenance(rows);
    } catch (e) {
      this.logger.warn(
        `Maintenance lookup failed, treating the platform as open: ${(e as Error).message}`,
      );
    }
    this.cache = { at: Date.now(), state };
    return state;
  }

  /** True when this account may keep working during maintenance. */
  static bypasses(
    state: MaintenanceState,
    email: string | null | undefined,
  ): boolean {
    return !!email && state.bypassEmails.has(email.trim().toLowerCase());
  }

  /** Throws the 503 the apps recognise when maintenance is on and this account is not on the allowlist. */
  async assertOpenFor(email: string | null | undefined): Promise<void> {
    const state = await this.state();
    if (state.enabled && !MaintenanceService.bypasses(state, email))
      throw maintenanceError(state.message);
  }
}

export function maintenanceError(message: string) {
  return new ServiceUnavailableException({
    statusCode: 503,
    code: MAINTENANCE_CODE,
    message,
    error: 'Service Unavailable',
  });
}
