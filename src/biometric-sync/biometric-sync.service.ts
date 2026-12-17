// Purpose: Case B biometric sync. An agent on the client's server reads their biometric database (Matrix COSEC view
//   dbo.Mx_VEW_UserAttendanceEvents) on a schedule and pushes the punches here; this turns them into Punch rows.
// Responsibilities:
//   - agent-facing: hand out the schedule (config), store punches (ingest), record each run's outcome (report)
//   - processing: raw punch -> employee (explicit mapping, else device user id = employee code) -> Punch(BIOMETRIC)
//     through AttendanceService.recordBiometricPunches, which applies the same checks as the Face API path
//   - HR/Admin: issue or rotate the agent key, edit the schedule, manage device-user mappings, re-run unmatched punches
//   - activation: an Admin creates a one-time code; the agent exchanges it (once, within 24h) for a new key, so the
//     person installing the agent never handles the key itself
// Important: the agent reads from `syncedThrough` (the end of its last fully successful window) less `lookbackDays`,
//   so days the client PC was off are caught up and late device uploads are re-read. The raw table's unique key drops the repeats, and
//   each raw punch is claimed (processedAt set) before processing, so two servers never write the same punch twice.
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuditModule, BiometricAgent, Prisma } from '@prisma/client';
import { CronTime } from 'cron';
import { randomBytes } from 'node:crypto';
import { AttendanceService } from '../attendance/attendance.service';
import {
  MAX_PUNCH_AGE_MS,
  MAX_PUNCH_FUTURE_MS,
} from '../attendance/punch-time-bounds';
import {
  AuditLogService,
  type LogAuditInput,
} from '../audit-log/audit-log.service';
import {
  PRISMA_CLIENT,
  type ExtendedPrismaClient,
} from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { sha256Hex } from './agent-key.guard';
import {
  ACTIVATION_CODE_TTL_MS,
  CLAIM_STALE_MS,
  MAX_BACKFILL_DAYS,
  MAX_BATCH_SIZE,
  PROCESS_CHUNK,
} from './biometric-sync.constants';
import {
  ActivateBiometricAgentDto,
  BiometricDiscoveryDto,
  BiometricPunchBatchDto,
  BiometricSyncReportDto,
  CreateBiometricMappingDto,
  UpdateBiometricSyncSettingsDto,
} from './biometric-sync.dto';

@Injectable()
export class BiometricSyncService {
  private readonly logger = new Logger(BiometricSyncService.name);
  // Organizations being processed by this server right now (one round at a time per organization).
  private readonly processing = new Set<string>();
  // Organizations that received punches while a round was running: one more round runs right after it.
  private readonly rerun = new Set<string>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
    private readonly auditLogService: AuditLogService,
  ) {}

  // ───────────────────────── Agent-facing ─────────────────────────

  async getAgentConfig(agent: BiometricAgent) {
    const org = await this.prisma.organization.findUnique({
      where: { id: agent.organizationId },
      select: { timezone: true, isActive: true },
    });
    await this.prisma.biometricAgent.update({
      where: { id: agent.id },
      data: { lastSeenAt: new Date() },
    });
    return {
      enabled: agent.enabled && !!org?.isActive,
      scheduleCron: agent.scheduleCron,
      // The device clock and the schedule are both in the company's own timezone.
      timezone: org?.timezone ?? 'Asia/Kolkata',
      lookbackDays: agent.lookbackDays,
      batchSize: MAX_BATCH_SIZE,
      // Sync from the last sync date: null until the first successful run, then the agent starts from here.
      syncedThrough: agent.syncedThrough?.toISOString() ?? null,
      initialBackfillDays: agent.initialBackfillDays,
      maxBackfillDays: MAX_BACKFILL_DAYS,
      // null until an Admin sets it: the agent then refuses to sync and says so in its log.
      sourceConfig: agent.sourceConfig ?? null,
    };
  }

  async ingest(agent: BiometricAgent, dto: BiometricPunchBatchDto) {
    if (!agent.enabled)
      throw new ForbiddenException(
        'Biometric sync is turned off for this company.',
      );
    const organizationId = agent.organizationId;

    const now = Date.now();
    let rejected = 0;
    const data: Prisma.BiometricRawPunchCreateManyInput[] = [];
    for (const p of dto.punches) {
      const t = new Date(p.punchTime).getTime();
      // Same bounds as any device punch (assertPunchTimeSane): nothing from the future or older than a backlog could be.
      if (
        Number.isNaN(t) ||
        t > now + MAX_PUNCH_FUTURE_MS ||
        t < now - MAX_PUNCH_AGE_MS
      ) {
        rejected++;
        continue;
      }
      data.push({
        organizationId,
        deviceUserId: p.deviceUserId.trim(),
        deviceId: p.deviceId?.trim() ?? '',
        direction: p.direction?.trim() || null,
        punchTime: new Date(t),
      });
    }

    const { count } = data.length
      ? await this.scopedPrisma.biometricRawPunch.createMany({
          data,
          skipDuplicates: true,
        })
      : { count: 0 };

    await this.prisma.biometricAgent.update({
      where: { id: agent.id },
      data: {
        lastSeenAt: new Date(),
        agentVersion: dto.agentVersion ?? agent.agentVersion,
      },
    });

    // Answer the agent now; turning punches into attendance (recalculating days) happens after the response.
    if (count > 0) this.processInBackground(organizationId);
    if (rejected)
      this.logger.warn(
        `Biometric sync org=${organizationId}: ${rejected} punch(es) with an impossible time refused`,
      );

    return {
      received: dto.punches.length,
      inserted: count,
      duplicates: data.length - count,
      rejected,
    };
  }

  async report(agent: BiometricAgent, dto: BiometricSyncReportDto) {
    const error = dto.error?.slice(0, 2000) ?? null;
    await this.scopedPrisma.biometricSyncLog.create({
      data: {
        organizationId: agent.organizationId,
        status: dto.status,
        fetched: dto.fetched ?? 0,
        inserted: dto.inserted ?? 0,
        durationMs: dto.durationMs ?? null,
        error,
      },
    });
    const now = new Date();
    await this.prisma.biometricAgent.update({
      where: { id: agent.id },
      data: {
        lastSeenAt: now,
        lastSyncAt: now,
        lastSyncStatus: dto.status,
        lastSyncError: error,
        ...(dto.machineName ? { lastRunMachine: dto.machineName } : {}),
      },
    });
    // The watermark only moves forward, and never past now (a PC with a wrong clock cannot skip days ahead).
    if (dto.status === 'SUCCESS' && dto.syncedThrough) {
      const through = new Date(
        Math.min(new Date(dto.syncedThrough).getTime(), now.getTime()),
      );
      await this.prisma.biometricAgent.updateMany({
        where: {
          id: agent.id,
          OR: [{ syncedThrough: null }, { syncedThrough: { lt: through } }],
        },
        data: { syncedThrough: through },
      });
    }
    if (dto.status === 'FAILED') {
      this.logger.error(
        `Biometric sync FAILED org=${agent.organizationId}: ${error}`,
      );
    }
    return { ok: true };
  }

  /** What the agent found on the PC (columns + a few rows), for the Control Panel's mapping dropdowns. */
  async recordDiscovery(agent: BiometricAgent, dto: BiometricDiscoveryDto) {
    await this.prisma.biometricAgent.update({
      where: { id: agent.id },
      data: {
        discoveredSource: JSON.parse(
          JSON.stringify(dto),
        ) as Prisma.InputJsonValue,
        discoveredAt: new Date(),
        lastSeenAt: new Date(),
      },
    });
    return { ok: true };
  }

  // ───────────────────────── Processing ─────────────────────────

  processInBackground(organizationId: string) {
    void this.processPending(organizationId).catch((e: Error) =>
      this.logger.error(
        `Biometric sync processing org=${organizationId} failed: ${e.message}`,
        e.stack,
      ),
    );
  }

  /** Turns every PENDING raw punch of the organization into a Punch (or marks it UNMAPPED / REJECTED). */
  async processPending(organizationId: string) {
    if (this.processing.has(organizationId)) {
      this.rerun.add(organizationId);
      return { processed: 0, unmapped: 0, rejected: 0 };
    }
    this.processing.add(organizationId);
    let processed = 0;
    let unmapped = 0;
    let rejected = 0;
    try {
      for (;;) {
        const candidates = await this.scopedPrisma.biometricRawPunch.findMany({
          where: { organizationId, status: 'PENDING', processedAt: null },
          orderBy: { punchTime: 'asc' },
          take: PROCESS_CHUNK,
        });
        if (candidates.length === 0) break;

        // Claim each row, so another server working on the same organization skips it.
        const claimedAt = new Date();
        const claimed: typeof candidates = [];
        for (const row of candidates) {
          const { count } =
            await this.scopedPrisma.biometricRawPunch.updateMany({
              where: {
                organizationId,
                id: row.id,
                status: 'PENDING',
                processedAt: null,
              },
              data: { processedAt: claimedAt },
            });
          if (count === 1) claimed.push(row);
        }
        if (claimed.length === 0) continue;

        const toEmployee = await this.resolveEmployees(organizationId, [
          ...new Set(claimed.map((r) => r.deviceUserId)),
        ]);
        const mapped = claimed.filter((r) => toEmployee.has(r.deviceUserId));
        const unmappedIds = claimed
          .filter((r) => !toEmployee.has(r.deviceUserId))
          .map((r) => r.id);

        if (unmappedIds.length) {
          await this.scopedPrisma.biometricRawPunch.updateMany({
            where: { organizationId, id: { in: unmappedIds } },
            data: { status: 'UNMAPPED' },
          });
          unmapped += unmappedIds.length;
        }
        if (mapped.length === 0) continue;

        const results = await this.attendanceService.recordBiometricPunches(
          organizationId,
          mapped.map((r) => ({
            employeeId: toEmployee.get(r.deviceUserId)!,
            punchTime: r.punchTime,
            rawPayload: {
              biometricRawPunchId: r.id,
              deviceUserId: r.deviceUserId,
              deviceId: r.deviceId || null,
              direction: r.direction,
            },
          })),
        );
        for (let i = 0; i < mapped.length; i++) {
          const result = results[i];
          if (result.ok) processed++;
          else rejected++;
          await this.scopedPrisma.biometricRawPunch.updateMany({
            where: { organizationId, id: mapped[i].id },
            data: result.ok
              ? { status: 'PROCESSED', punchId: result.punchId, reason: null }
              : { status: 'REJECTED', reason: result.reason.slice(0, 500) },
          });
        }
      }
    } finally {
      this.processing.delete(organizationId);
      if (this.rerun.delete(organizationId))
        this.processInBackground(organizationId);
    }
    if (processed || unmapped || rejected) {
      this.logger.log(
        `Biometric sync org=${organizationId}: processed=${processed} unmapped=${unmapped} rejected=${rejected}`,
      );
    }
    return { processed, unmapped, rejected };
  }

  /** deviceUserId -> User.id: an explicit mapping first, else an employee whose code equals the device user id. */
  private async resolveEmployees(
    organizationId: string,
    deviceUserIds: string[],
  ) {
    const result = new Map<string, string>();
    const mappings = await this.scopedPrisma.biometricDeviceMapping.findMany({
      where: { organizationId, deviceUserId: { in: deviceUserIds } },
      select: { deviceUserId: true, employeeId: true },
    });
    for (const m of mappings) result.set(m.deviceUserId, m.employeeId);

    const rest = deviceUserIds.filter((id) => !result.has(id));
    if (rest.length) {
      const users = await this.scopedPrisma.user.findMany({
        where: { organizationId, employeeId: { in: rest } },
        select: { id: true, employeeId: true },
      });
      for (const u of users) result.set(u.employeeId, u.id);
    }
    return result;
  }

  /** Releases rows claimed by a server that stopped mid-way, and processes organizations with punches still waiting. */
  async sweepPending() {
    const cutoff = new Date(Date.now() - CLAIM_STALE_MS);
    const stale = await this.prisma.biometricRawPunch.updateMany({
      where: { status: 'PENDING', processedAt: { lt: cutoff } },
      data: { processedAt: null },
    });
    if (stale.count)
      this.logger.warn(
        `Biometric sync: released ${stale.count} punch(es) left half-processed`,
      );

    const waiting = await this.prisma.biometricRawPunch.groupBy({
      by: ['organizationId'],
      where: { status: 'PENDING', processedAt: null },
    });
    for (const { organizationId } of waiting) {
      await this.processPending(organizationId).catch((e: Error) =>
        this.logger.error(
          `Biometric sync processing org=${organizationId} failed: ${e.message}`,
        ),
      );
    }
  }

  // ───────────────────────── HR / Admin ─────────────────────────

  /**
   * Org audit log for an HR/Admin action. A null actor is a Control Panel Super Admin: AuditLog.actorId must be a
   * User, and the panel records its own actions (control-center/cc-audit.interceptor.ts).
   */
  private async audit(
    input: Omit<LogAuditInput, 'actorId'> & { actorId: string | null },
  ) {
    if (input.actorId === null) return;
    await this.auditLogService.log({ ...input, actorId: input.actorId });
  }

  async getStatus(organizationId: string) {
    const agent = await this.prisma.biometricAgent.findUnique({
      where: { organizationId },
    });
    const counts = await this.scopedPrisma.biometricRawPunch.groupBy({
      by: ['status'],
      where: { organizationId },
      _count: { _all: true },
    });
    const recentRuns = await this.scopedPrisma.biometricSyncLog.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return {
      configured: !!agent,
      agent: agent ? publicAgent(agent) : null,
      punches: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      recentRuns,
    };
  }

  /** Creates the agent for the organization, or rotates its key. The key is shown once; only its hash is stored. */
  async issueAgentKey(organizationId: string, actorId: string | null) {
    const { keyPrefix, keyHash, agentKey } = newAgentKey();
    const existing = await this.prisma.biometricAgent.findUnique({
      where: { organizationId },
      select: { id: true },
    });
    await this.prisma.biometricAgent.upsert({
      where: { organizationId },
      create: { organizationId, keyPrefix, keyHash },
      update: { keyPrefix, keyHash },
    });
    await this.audit({
      actorId,
      action: existing
        ? 'BIOMETRIC_AGENT_KEY_ROTATED'
        : 'BIOMETRIC_AGENT_KEY_CREATED',
      module: AuditModule.ATTENDANCE,
      organizationId,
    });
    return { agentKey };
  }

  /**
   * A one-time code for installing the agent: typed once on the client PC (`drect-agent activate <code>`), which
   * exchanges it for a new key. Creating a new code replaces any unused one; the current key keeps working until
   * the code is used.
   */
  async createActivationCode(organizationId: string, actorId: string | null) {
    const code = newActivationCode();
    const expiresAt = new Date(Date.now() + ACTIVATION_CODE_TTL_MS);
    const activation = {
      activationCodeHash: sha256Hex(normalizeActivationCode(code)),
      activationExpiresAt: expiresAt,
      activationCreatedById: actorId,
    };
    // No agent yet: create it with a key nobody holds; activation replaces it.
    const { keyPrefix, keyHash } = newAgentKey();
    await this.prisma.biometricAgent.upsert({
      where: { organizationId },
      create: { organizationId, keyPrefix, keyHash, ...activation },
      update: activation,
    });
    await this.audit({
      actorId,
      action: 'BIOMETRIC_AGENT_ACTIVATION_CODE_CREATED',
      module: AuditModule.ATTENDANCE,
      organizationId,
      details: { expiresAt: expiresAt.toISOString() },
    });
    return { activationCode: code, expiresAt };
  }

  /** Called by the agent (no key yet): a valid, unexpired code is used up and a new key is returned once. */
  async activate(dto: ActivateBiometricAgentDto, ip?: string) {
    const invalid = () =>
      new UnauthorizedException(
        'This activation code is wrong, already used or expired. Create a new one in Drect HR.',
      );
    const codeHash = sha256Hex(normalizeActivationCode(dto.code));
    const agent = await this.prisma.biometricAgent.findUnique({
      where: { activationCodeHash: codeHash },
    });
    if (!agent?.activationExpiresAt || agent.activationExpiresAt < new Date())
      throw invalid();

    const { keyPrefix, keyHash, agentKey } = newAgentKey();
    // Conditional on the code still being there, so two calls racing with one code cannot both get a key.
    const { count } = await this.prisma.biometricAgent.updateMany({
      where: { id: agent.id, activationCodeHash: codeHash },
      data: {
        keyPrefix,
        keyHash,
        activationCodeHash: null,
        activationExpiresAt: null,
        activationCreatedById: null,
        lastRunMachine: dto.machineName?.trim() || null,
      },
    });
    if (count !== 1) throw invalid();

    if (agent.activationCreatedById) {
      await this.auditLogService.log({
        actorId: agent.activationCreatedById,
        action: 'BIOMETRIC_AGENT_ACTIVATED',
        module: AuditModule.ATTENDANCE,
        organizationId: agent.organizationId,
        ipAddress: ip,
        details: { machineName: dto.machineName ?? null },
      });
    }
    const org = await this.prisma.organization.findUnique({
      where: { id: agent.organizationId },
      select: { name: true },
    });
    return { agentKey, organizationName: org?.name ?? null };
  }

  async updateSettings(
    organizationId: string,
    dto: UpdateBiometricSyncSettingsDto,
    actorId: string | null,
  ) {
    const data: Prisma.BiometricAgentUpdateInput = {};
    if (dto.enabled !== undefined) data.enabled = dto.enabled;
    if (dto.lookbackDays !== undefined) data.lookbackDays = dto.lookbackDays;
    if (dto.scheduleCron !== undefined)
      data.scheduleCron = validateCron(dto.scheduleCron);
    if (dto.initialBackfillDays !== undefined)
      data.initialBackfillDays = dto.initialBackfillDays;
    if (dto.sourceConfig !== undefined)
      data.sourceConfig = JSON.parse(
        JSON.stringify(dto.sourceConfig),
      ) as Prisma.InputJsonValue;
    if (dto.allowedIps !== undefined)
      data.allowedIps = [...new Set(dto.allowedIps.map((ip) => ip.trim()))];
    if (dto.resetSyncedThrough !== undefined)
      data.syncedThrough = new Date(dto.resetSyncedThrough);

    const agent = await this.prisma.biometricAgent.findUnique({
      where: { organizationId },
      select: { id: true },
    });
    if (!agent) throw new NotFoundException('Generate the agent key first.');
    const updated = await this.prisma.biometricAgent.update({
      where: { organizationId },
      data,
    });
    await this.audit({
      actorId,
      action: 'BIOMETRIC_SYNC_SETTINGS_UPDATED',
      module: AuditModule.ATTENDANCE,
      organizationId,
      details: { ...dto },
    });
    // The agent picks the change up on its next config refresh (every 10 minutes).
    return publicAgent(updated);
  }

  /** Employees by code or name, for the device-user mapping picker. */
  searchEmployees(organizationId: string, q?: string) {
    const term = q?.trim();
    return this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        ...(term
          ? {
              OR: [
                { employeeId: { contains: term, mode: 'insensitive' } },
                { name: { contains: term, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      select: { id: true, employeeId: true, name: true },
      orderBy: { employeeId: 'asc' },
      take: 20,
    });
  }

  listMappings(organizationId: string) {
    return this.scopedPrisma.biometricDeviceMapping.findMany({
      where: { organizationId },
      orderBy: { deviceUserId: 'asc' },
      include: {
        employee: { select: { id: true, employeeId: true, name: true } },
      },
    });
  }

  async createMapping(
    organizationId: string,
    dto: CreateBiometricMappingDto,
    actorId: string | null,
  ) {
    const deviceUserId = dto.deviceUserId.trim();
    const employee = await this.scopedPrisma.user.findFirst({
      where: { organizationId, id: dto.employeeId },
      select: { id: true },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
    const taken = await this.scopedPrisma.biometricDeviceMapping.findFirst({
      where: { organizationId, deviceUserId },
    });
    if (taken)
      throw new ConflictException(
        `Device user ${deviceUserId} is already matched to an employee.`,
      );

    const mapping = await this.scopedPrisma.biometricDeviceMapping.create({
      data: { organizationId, deviceUserId, employeeId: employee.id },
    });
    await this.audit({
      actorId,
      action: 'BIOMETRIC_MAPPING_CREATED',
      module: AuditModule.ATTENDANCE,
      organizationId,
      targetId: employee.id,
      details: { deviceUserId },
    });
    // Punches already waiting for this device user go through now.
    await this.requeue(organizationId, { deviceUserId });
    return mapping;
  }

  async deleteMapping(
    organizationId: string,
    id: string,
    actorId: string | null,
  ) {
    const { count } = await this.scopedPrisma.biometricDeviceMapping.deleteMany(
      { where: { organizationId, id } },
    );
    if (!count) throw new NotFoundException('Mapping not found.');
    await this.audit({
      actorId,
      action: 'BIOMETRIC_MAPPING_DELETED',
      module: AuditModule.ATTENDANCE,
      organizationId,
      targetId: id,
    });
    return { ok: true };
  }

  /** Device user ids that sent punches but match no employee yet, for the mapping screen. */
  async listUnmapped(organizationId: string) {
    const rows = await this.scopedPrisma.biometricRawPunch.groupBy({
      by: ['deviceUserId'],
      where: { organizationId, status: 'UNMAPPED' },
      _count: { _all: true },
      _max: { punchTime: true },
    });
    return rows.map((r) => ({
      deviceUserId: r.deviceUserId,
      punches: r._count._all,
      lastPunchAt: r._max.punchTime,
    }));
  }

  /** Punches refused for an employee (inactive, payroll locked ...), with the reason. */
  listRejected(organizationId: string) {
    return this.scopedPrisma.biometricRawPunch.findMany({
      where: { organizationId, status: 'REJECTED' },
      orderBy: { punchTime: 'desc' },
      take: 200,
    });
  }

  /** Runs UNMAPPED (and, if asked, REJECTED) punches again, e.g. after adding mappings or unlocking payroll. */
  async reprocess(organizationId: string, includeRejected: boolean) {
    const requeued = await this.requeue(organizationId, {
      status: { in: includeRejected ? ['UNMAPPED', 'REJECTED'] : ['UNMAPPED'] },
    });
    return { requeued };
  }

  private async requeue(
    organizationId: string,
    where: Prisma.BiometricRawPunchWhereInput,
  ) {
    const { count } = await this.scopedPrisma.biometricRawPunch.updateMany({
      where: { status: { in: ['UNMAPPED'] }, ...where, organizationId },
      data: { status: 'PENDING', processedAt: null, reason: null },
    });
    if (count) this.processInBackground(organizationId);
    return count;
  }
}

/** The agent row without its secrets: keyPrefix only identifies which key is in use. */
function publicAgent(agent: BiometricAgent) {
  const {
    keyHash: _keyHash,
    activationCodeHash,
    activationCreatedById: _by,
    ...rest
  } = agent;
  return { ...rest, activationPending: !!activationCodeHash };
}

/** "<prefix>.<secret>": the prefix finds the row, only the secret's SHA-256 is stored. */
function newAgentKey() {
  const keyPrefix = randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return {
    keyPrefix,
    keyHash: sha256Hex(secret),
    agentKey: `${keyPrefix}.${secret}`,
  };
}

// Crockford base32: no I, L, O or U, so a code read aloud or typed by hand is hard to get wrong.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 12 characters × 5 bits = 60 random bits, shown as XXXX-XXXX-XXXX. */
export function newActivationCode(): string {
  // 256 is a multiple of 32, so `byte & 31` is uniform.
  const chars = [...randomBytes(12)].map((b) => CODE_ALPHABET[b & 31]);
  return [0, 4, 8].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

/** Upper-cases, drops dashes and spaces, and reads O as 0 and I/L as 1, as Crockford base32 does. */
export function normalizeActivationCode(code: string): string {
  return code
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** A 5-field cron (minute hour day month weekday), as the agent's scheduler reads it. */
export function validateCron(expression: string): string {
  const expr = expression.trim().replace(/\s+/g, ' ');
  if (expr.split(' ').length !== 5) {
    throw new BadRequestException(
      'The schedule must have 5 fields: minute hour day month weekday.',
    );
  }
  try {
    new CronTime(expr);
  } catch {
    throw new BadRequestException(
      'The schedule is not a valid cron expression.',
    );
  }
  return expr;
}
