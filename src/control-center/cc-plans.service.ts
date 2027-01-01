// Purpose: plans and subscriptions for the Control Panel.
// Important: a plan that has subscriptions cannot be deleted (mark it DEPRECATED instead), so billing history stays readable.
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { CcPlan, Prisma } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { requireReason, validatePlanInput } from './cc-validation';
import { addMonths, num, orgSlug, paging, TERM_MONTHS, type PageQuery, likeEscape } from './cc-util';

const PLAN_FIELDS = ['name', 'code', 'billingModel', 'currency', 'trialDays', 'perEmployeeRate', 'termMonths', 'basePrice', 'includedEmployees', 'perExtraEmployeeRate', 'seatLimit', 'gstApplicable', 'whiteLabelEligible', 'features', 'limits', 'isPublic', 'status'] as const;

export const planOut = (p: CcPlan) => ({
  ...p,
  perEmployeeRate: num(p.perEmployeeRate),
  basePrice: num(p.basePrice),
  perExtraEmployeeRate: num(p.perExtraEmployeeRate),
  createdAt: p.createdAt.toISOString(),
});

@Injectable()
export class CcPlansService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ExtendedPrismaClient) {}

  async listPlans(q: PageQuery & { includeArchived?: string }) {
    const { page, pageSize, skip, take } = paging(q);
    // Archived plans stay out of pickers and the catalog unless asked for, but their history is kept.
    const notArchived: Prisma.CcPlanWhereInput = q.includeArchived === 'true' ? {} : { status: { not: 'ARCHIVED' } };
    const where: Prisma.CcPlanWhereInput = q.q ? { ...notArchived, OR: [{ name: { contains: likeEscape(q.q), mode: 'insensitive' } }, { code: { contains: likeEscape(q.q), mode: 'insensitive' } }] } : notArchived;
    const [rows, total] = await Promise.all([
      this.prisma.ccPlan.findMany({ where, orderBy: [{ perEmployeeRate: { sort: 'desc', nulls: 'last' } }, { name: 'asc' }], skip, take }),
      this.prisma.ccPlan.count({ where }),
    ]);
    // How many companies are on each plan right now (pilot, paying or overdue).
    const counts = await this.prisma.ccSubscription.groupBy({ by: ['planId'], where: { planId: { in: rows.map((r) => r.id) }, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] } }, _count: { _all: true } });
    const byPlan = new Map(counts.map((c) => [c.planId, c._count._all]));
    return { data: rows.map((r) => ({ ...planOut(r), companyCount: byPlan.get(r.id) ?? 0 })), page, pageSize, total };
  }

  async getPlan(id: string) {
    const p = await this.prisma.ccPlan.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Plan not found.');
    return planOut(p);
  }

  private pick(body: Record<string, unknown>) {
    const data: Record<string, unknown> = {};
    for (const k of PLAN_FIELDS) if (k in body) data[k] = body[k];
    return data as Prisma.CcPlanUncheckedCreateInput;
  }

  async createPlan(body: Record<string, unknown>) {
    const data = this.pick(body);
    if (!data.name || !data.code) throw new BadRequestException('Name and code are required.');
    validatePlanInput(data);
    try {
      return planOut(await this.prisma.ccPlan.create({ data }));
    } catch {
      throw new ConflictException('A plan with this code already exists.');
    }
  }

  async updatePlan(id: string, body: Record<string, unknown>) {
    await this.getPlan(id);
    const data = this.pick(body);
    validatePlanInput(data);
    return planOut(await this.prisma.ccPlan.update({ where: { id }, data }));
  }

  async removePlan(id: string) {
    await this.getPlan(id);
    if (await this.prisma.ccSubscription.count({ where: { planId: id } }))
      throw new ConflictException('This plan has subscriptions. Mark it Deprecated instead of deleting it.');
    await this.prisma.ccPlan.delete({ where: { id } });
  }

  // ---- subscriptions ----
  private subOut(s: Prisma.CcSubscriptionGetPayload<{ include: { plan: true; organization: true } }>) {
    const org = s.organization;
    return {
      id: s.id, organizationId: s.organizationId,
      organization: { id: org.id, name: org.companyName || org.name, slug: orgSlug(org.companyName || org.name, org.id) },
      planId: s.planId, plan: planOut(s.plan), term: s.term, termMonths: s.termMonths,
      includedEmployeesSnap: s.includedEmployeesSnap, customPerEmployeeRate: num(s.customPerEmployeeRate), maxEmployees: s.maxEmployees, maxStorageMb: s.maxStorageMb, status: s.status,
      trialEndsAt: s.trialEndsAt?.toISOString() ?? null, currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd, cancelReason: s.cancelReason, canceledAt: s.canceledAt?.toISOString() ?? null, createdAt: s.createdAt.toISOString(),
    };
  }
  private readonly incl = { plan: true, organization: true } as const;

  async listSubscriptions(q: PageQuery & { status?: string; organizationId?: string; renewingInDays?: string }) {
    const { page, pageSize, skip, take } = paging(q);
    // Renewing soon = active, not set to cancel, and the current period ends within the next N days.
    const days = Number(q.renewingInDays);
    const renewing: Prisma.CcSubscriptionWhereInput = Number.isFinite(days) && days > 0 ? { status: 'ACTIVE', cancelAtPeriodEnd: false, currentPeriodEnd: { gte: new Date(), lte: new Date(Date.now() + Math.min(days, 365) * 86_400_000) } } : {};
    const where: Prisma.CcSubscriptionWhereInput = { ...renewing, ...(q.status ? { status: q.status } : {}), ...(q.organizationId ? { organizationId: q.organizationId } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.ccSubscription.findMany({ where, include: this.incl, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.ccSubscription.count({ where }),
    ]);
    return { data: rows.map((r) => this.subOut(r)), page, pageSize, total };
  }

  async getSubscription(id: string) {
    const s = await this.prisma.ccSubscription.findUnique({ where: { id }, include: this.incl });
    if (!s) throw new NotFoundException('Subscription not found.');
    return this.subOut(s);
  }

  /** The terms a plan offers (Starter: monthly/yearly, Professional: yearly, Business: 5 years). Defaults to the first. */
  private pickTerm(plan: CcPlan, wanted?: string) {
    const terms = (plan.limits as { allowedTerms?: string[] })?.allowedTerms ?? ['MONTHLY'];
    if (wanted && !terms.includes(wanted)) throw new BadRequestException(`${plan.name} is only offered as: ${terms.join(', ')}.`);
    const term = wanted ?? terms[0];
    return { term, termMonths: TERM_MONTHS[term] ?? 1 };
  }
  /** A plan with no per-employee rate (Enterprise) needs a negotiated one before it can be billed. */
  /** A hard employee limit must be a whole number of at least 1 (null clears it). */
  private pickMax(v?: number | null) {
    if (v == null) return null;
    if (!Number.isInteger(Number(v)) || Number(v) < 1) throw new BadRequestException('The employee limit must be a whole number of at least 1.');
    return Number(v);
  }
  private pickRate(plan: CcPlan, rate?: number | null) {
    if (rate != null && !(Number(rate) >= 0)) throw new BadRequestException('The rate must be zero or more (zero makes it free).');
    // Custom pricing = the plan states no price at all. A plan priced at 0 (a free plan, base price 0) is priced, so no rate is needed.
    if (rate == null && plan.perEmployeeRate == null && plan.basePrice == null) throw new BadRequestException(`${plan.name} has custom pricing: enter the agreed per-employee rate.`);
    return rate ?? null;
  }

  async createSubscription(b: { organizationId: string; planId: string; trialDaysOverride?: number; term?: string; customPerEmployeeRate?: number | null; maxEmployees?: number | null }) {
    if (typeof b?.planId !== 'string' || !b.planId) throw new BadRequestException('Choose a plan.');
    if (typeof b?.organizationId !== 'string' || !b.organizationId) throw new BadRequestException('Choose a company.');
    const [org, plan] = await Promise.all([this.prisma.organization.findFirst({ where: { id: b.organizationId } }), this.prisma.ccPlan.findUnique({ where: { id: b.planId } })]);
    if (!org) throw new NotFoundException('Organization not found.');
    if (!plan) throw new NotFoundException('Plan not found.');
    if (org.platformStatus === 'PENDING') throw new ConflictException('This company is still awaiting approval. Approve it before giving it a subscription.');
    const { term, termMonths } = this.pickTerm(plan, b.term);
    const customRate = this.pickRate(plan, b.customPerEmployeeRate);
    const maxEmployees = this.pickMax(b.maxEmployees);
    if (b.trialDaysOverride != null && (!Number.isInteger(b.trialDaysOverride) || b.trialDaysOverride < 0 || b.trialDaysOverride > 365)) throw new BadRequestException('Trial days must be a whole number from 0 to 365.');
    const trialDays = b.trialDaysOverride ?? plan.trialDays;
    const now = new Date();
    const trialEndsAt = trialDays > 0 ? new Date(now.getTime() + trialDays * 86400000) : null;
    // The "only one live subscription" check and the create run under a per-company lock, so two simultaneous requests
    // cannot both pass the check.
    const s = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cc-sub:${org.id}`}))`;
      if (await tx.ccSubscription.count({ where: { organizationId: org.id, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] } } }))
        throw new ConflictException('This organization already has a live subscription. Change its plan instead.');
      return tx.ccSubscription.create({
        data: { organizationId: org.id, planId: plan.id, term, termMonths, customPerEmployeeRate: customRate, maxEmployees, includedEmployeesSnap: plan.includedEmployees, status: trialEndsAt ? 'TRIALING' : 'ACTIVE', trialEndsAt, currentPeriodEnd: trialEndsAt ?? addMonths(now, termMonths) },
        include: this.incl,
      });
    });
    return this.subOut(s);
  }

  async changePlan(id: string, b: { planId: string; prorate?: boolean; term?: string; customPerEmployeeRate?: number | null; maxEmployees?: number | null }) {
    const plan = await this.prisma.ccPlan.findUnique({ where: { id: b.planId } });
    if (!plan) throw new NotFoundException('Plan not found.');
    const current = await this.getSubscription(id);
    const { term, termMonths } = this.pickTerm(plan, b.term);
    const customRate = this.pickRate(plan, b.customPerEmployeeRate);
    if (current.planId === plan.id && current.term === term && (current.customPerEmployeeRate ?? null) === (customRate ?? null)) throw new ConflictException('The company is already on this plan. Pick a different plan or change the term.');
    return this.subOut(await this.prisma.ccSubscription.update({ where: { id }, data: { planId: plan.id, term, termMonths, customPerEmployeeRate: customRate, ...('maxEmployees' in b ? { maxEmployees: this.pickMax(b.maxEmployees) } : {}), includedEmployeesSnap: plan.includedEmployees }, include: this.incl }));
  }

  /** Change only the billing term or the agreed rate on the current plan. */
  async updateSubscription(id: string, b: { term?: string; customPerEmployeeRate?: number | null; maxEmployees?: number | null; maxStorageMb?: number | null }) {
    const s = await this.prisma.ccSubscription.findUnique({ where: { id }, include: { plan: true } });
    if (!s) throw new NotFoundException('Subscription not found.');
    const data: Prisma.CcSubscriptionUpdateInput = {};
    if (b.term) { const t = this.pickTerm(s.plan, b.term); data.term = t.term; data.termMonths = t.termMonths; }
    if ('customPerEmployeeRate' in b) data.customPerEmployeeRate = this.pickRate(s.plan, b.customPerEmployeeRate);
    if ('maxEmployees' in b) data.maxEmployees = this.pickMax(b.maxEmployees);
    if ('maxStorageMb' in b) data.maxStorageMb = this.pickMax(b.maxStorageMb);
    return this.subOut(await this.prisma.ccSubscription.update({ where: { id }, data, include: this.incl }));
  }

  /** The reason is required; it is kept in the audit log with the request. */
  async cancel(id: string, atPeriodEnd: boolean, reason?: string) {
    const why = requireReason(reason, 'cancelling this subscription');
    await this.getSubscription(id);
    return this.subOut(await this.prisma.ccSubscription.update({ where: { id }, data: atPeriodEnd ? { cancelAtPeriodEnd: true, cancelReason: why, canceledAt: new Date() } : { status: 'CANCELED', cancelAtPeriodEnd: false, cancelReason: why, canceledAt: new Date() }, include: this.incl }));
  }

  async resume(id: string) {
    const s = await this.getSubscription(id);
    if (!(s.status === 'CANCELED' || s.status === 'EXPIRED' || s.cancelAtPeriodEnd)) throw new ConflictException('This subscription is not cancelled, so there is nothing to resume.');
    const status = s.status === 'CANCELED' || s.status === 'EXPIRED' ? 'ACTIVE' : s.status;
    return this.subOut(await this.prisma.ccSubscription.update({ where: { id }, data: { cancelAtPeriodEnd: false, status, cancelReason: null, canceledAt: null }, include: this.incl }));
  }
}
