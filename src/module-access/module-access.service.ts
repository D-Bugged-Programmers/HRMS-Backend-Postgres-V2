// Purpose: answers "is this HRMS module switched on for this company?" using the Control Center's feature flags.
// Important: a module is ON unless its flag is explicitly false (company override first, then the flag's default).
//   Fails OPEN: if the lookup errors, customers keep working. Results are cached for 30s per company; the Control
//   Center clears the cache the moment a Super Admin changes a flag, so a switch takes effect immediately on that server.
import { ForbiddenException, Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { employeeLimitMessage, employeeRoom } from './employee-room';
import { ACCOUNT_LABELS, ORG_ITEM_LABELS, SCREEN_SWITCH_LABELS } from './module-routes';
import { registerModuleGate } from './module-gate';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';

const TTL_MS = 30_000;

@Injectable()
export class ModuleAccessService implements OnModuleInit {
  private readonly logger = new Logger(ModuleAccessService.name);
  private cache = new Map<string, { at: number; disabled: Set<string> }>();
  private featureCache = new Map<string, { at: number; on: boolean }>();

  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ExtendedPrismaClient) {}

  onModuleInit() {
    registerModuleGate(this);
  }

  /**
   * Of these organizations, the ones that still have the module on. One query pair for the whole list (scheduled jobs loop over
   * every company, so asking per company would be thousands of lookups). Fails open like disabledFor.
   */
  async enabledAmong(organizationIds: string[], module: string): Promise<Set<string>> {
    try {
      const [flag, overrides] = await Promise.all([
        this.prisma.ccFeatureFlag.findUnique({ where: { key: module } }),
        this.prisma.ccFlagOverride.findMany({ where: { flagKey: module, organizationId: { in: organizationIds } } }),
      ]);
      if (!flag || flag.status !== 'ACTIVE') return new Set(organizationIds);
      const over = new Map(overrides.map((o) => [o.organizationId, o.value]));
      return new Set(organizationIds.filter((id) => (over.has(id) ? over.get(id) : flag.defaultValue) !== false));
    } catch (e) {
      this.logger.warn(`Module lookup failed, allowing all: ${(e as Error).message}`);
      return new Set(organizationIds);
    }
  }

  /**
   * Whether an opt-in feature (e.g. 'feature.sister_companies') is switched ON for this organization: the company's own override first,
   * else the flag's default. Unlike modules, a feature is OFF unless explicitly on; a missing or inactive flag, or any lookup error, is off.
   */
  async featureEnabledFor(organizationId: string, key: string): Promise<boolean> {
    const k = `${organizationId}:${key}`;
    const hit = this.featureCache.get(k);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.on;
    try {
      const [flag, override] = await Promise.all([
        this.prisma.ccFeatureFlag.findUnique({ where: { key } }),
        this.prisma.ccFlagOverride.findFirst({ where: { organizationId, flagKey: key } }),
      ]);
      const on = !!flag && flag.status === 'ACTIVE' && (override ? override.value === true : flag.defaultValue === true);
      this.featureCache.set(k, { at: Date.now(), on });
      return on;
    } catch (e) {
      this.logger.warn(`Feature lookup failed, treating ${key} as off: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * The module keys this company's plan includes (the plan's `limits.modules` list), or null when the plan does not list any, which
   * means every module is included. (`features` is marketing text and is not read.) Uses the company's latest subscription.
   */
  async planModulesFor(organizationId: string): Promise<Set<string> | null> {
    const sub = await this.prisma.ccSubscription.findFirst({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      select: { plan: { select: { limits: true } } },
    });
    const list = (sub?.plan?.limits as { modules?: unknown } | null | undefined)?.modules;
    const keys = Array.isArray(list) ? list.filter((k): k is string => typeof k === 'string' && k.startsWith('module.')) : [];
    return keys.length > 0 ? new Set(keys) : null;
  }

  // Companies whose Control Panel switch (not their own) has Work From Home off, as last read by disabledFor.
  private readonly wfhSwitchedOff = new Set<string>();

  /** Whether the Control Panel allows Work From Home, so Organization Settings may offer the company its own switch. */
  async wfhAllowedByPlatform(organizationId: string): Promise<boolean> {
    await this.disabledFor(organizationId);
    return !this.wfhSwitchedOff.has(organizationId);
  }

  // Same for comp-off.
  private readonly compOffSwitchedOff = new Set<string>();

  async compOffAllowedByPlatform(organizationId: string): Promise<boolean> {
    await this.disabledFor(organizationId);
    return !this.compOffSwitchedOff.has(organizationId);
  }

  /** Called after a company saves its settings, so its own switches apply at once. */
  forget(organizationId: string): void {
    this.cache.delete(organizationId);
  }

  private async companySwitches(organizationId: string): Promise<{ enableWFH?: boolean; enableCompOff?: boolean }> {
    try {
      return (await this.prisma.organization.findUnique({ where: { id: organizationId }, select: { enableWFH: true, enableCompOff: true } })) ?? {};
    } catch {
      return {};
    }
  }

  /** Features the company Admin hid on the web and in the mobile app (menus and screens only; nothing is refused). */
  async hiddenFeatures(organizationId: string): Promise<{ web: string[]; app: string[] }> {
    try {
      const org = await this.prisma.organization.findUnique({ where: { id: organizationId }, select: { hiddenFeatures: true } });
      const hidden = (org?.hiddenFeatures ?? {}) as { web?: unknown; app?: unknown };
      const list = (v: unknown) => (Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);
      return { web: list(hidden.web), app: list(hidden.app) };
    } catch {
      return { web: [], app: [] };
    }
  }

  /** Flag keys (module.*) that are switched off for this organization. */
  async disabledFor(organizationId: string): Promise<Set<string>> {
    const hit = this.cache.get(organizationId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.disabled;
    try {
      const [flags, overrides] = await Promise.all([
        this.prisma.ccFeatureFlag.findMany({ where: { key: { startsWith: 'module.' }, status: 'ACTIVE' } }),
        this.prisma.ccFlagOverride.findMany({ where: { organizationId, flagKey: { startsWith: 'module.' } } }),
      ]);
      const over = new Map(overrides.map((o) => [o.flagKey, o.value]));
      const disabled = new Set(flags.filter((f) => (over.has(f.key) ? over.get(f.key) : f.defaultValue) === false).map((f) => f.key));
      // Effective access = plan includes it AND the company switch is on (the role check is separate). A company switch can only
      // take a module away, never add one the plan does not include.
      const inPlan = await this.planModulesFor(organizationId);
      if (inPlan) for (const f of flags) if (!inPlan.has(f.key) && !(f.key in ACCOUNT_LABELS) && !(f.key in ORG_ITEM_LABELS) && !(f.key in SCREEN_SWITCH_LABELS)) disabled.add(f.key);
      // Work From Home is also off when the company's own switch (Organization Settings > Attendance) is off, or with Attendance.
      this.wfhSwitchedOff[disabled.has('module.feature_wfh') ? 'add' : 'delete'](organizationId);
      const company = await this.companySwitches(organizationId);
      if (disabled.has('module.attendance') || company.enableWFH === false) disabled.add('module.feature_wfh');
      // Comp-off likewise: its own Control Panel switch, the company's switch, or the whole Leave module.
      this.compOffSwitchedOff[disabled.has('module.feature_comp_off') ? 'add' : 'delete'](organizationId);
      if (disabled.has('module.leave') || company.enableCompOff === false) disabled.add('module.feature_comp_off');
      this.cache.set(organizationId, { at: Date.now(), disabled });
      return disabled;
    } catch (e) {
      this.logger.warn(`Module lookup failed, allowing access: ${(e as Error).message}`);
      return new Set();
    }
  }

  /**
   * Refuses (403 EMPLOYEE_LIMIT_REACHED) when adding `adding` more active employees would pass the hard limit the Super
   * Admin set on this company's subscription. No limit set, no subscription, or any lookup error: allowed (fails open).
   */
  async assertEmployeeRoom(organizationId: string, adding = 1): Promise<void> {
    let verdict;
    try {
      const sub = await this.prisma.ccSubscription.findFirst({
        where: { organizationId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] } },
        orderBy: { createdAt: 'desc' },
        select: { maxEmployees: true },
      });
      if (sub?.maxEmployees == null) return;
      const used = await this.prisma.user.count({ where: { organizationId, isActive: true } });
      verdict = employeeRoom(sub.maxEmployees, used, adding);
    } catch (e) {
      this.logger.warn(`Employee limit check failed, allowing: ${(e as Error).message}`);
      return;
    }
    if (!verdict.allowed) throw new ForbiddenException({ statusCode: 403, code: 'EMPLOYEE_LIMIT_REACHED', message: employeeLimitMessage(verdict) });
  }

  /** Called by the Control Center after any flag or override change. */
  clear() {
    this.cache.clear();
    this.featureCache.clear();
  }
}
