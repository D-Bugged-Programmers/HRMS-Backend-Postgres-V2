// Purpose: small helpers shared by the Control Center services (paging, money, slugs).
import type { Prisma } from '@prisma/client';
export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'org';
/** The panel shows a slug; the HRMS table has none, so it is derived (id suffix keeps equal names distinct). */
export const orgSlug = (name: string, id: string) => `${slugify(name)}-${id.slice(0, 6)}`;
/** Prisma Decimal (or null) -> number for JSON. */
export const num = (d: { toString(): string } | null | undefined): number | null => (d == null ? null : Number(d.toString()));
/** Escapes % _ and \\ so a search for them finds those characters instead of matching everything. */
export const likeEscape = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);
/** A positive whole number from a query string, or the fallback (so ?page=abc never reaches the database as NaN). */
export const intParam = (v: unknown, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
export interface PageQuery { page?: string | number; pageSize?: string | number; q?: string; sort?: string }
export function paging(q: PageQuery) {
  const page = intParam(q.page, 1, 1, 100000);
  const pageSize = intParam(q.pageSize, 20, 1, 100);
  const [field, dir] = (q.sort ?? '').split(':');
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize, field, dir: dir === 'asc' ? ('asc' as const) : ('desc' as const) };
}
export const TERM_MONTHS: Record<string, number> = { MONTHLY: 1, YEARLY: 12, FIVE_YEAR: 60, TEN_YEAR: 120 };
export const addMonths = (d: Date, m: number) => new Date(new Date(d).setMonth(d.getMonth() + m));

/**
 * What an organization owes per month on a plan: employees x rate, with employees above includedEmployees charged at
 * perExtraEmployeeRate. A yearly term uses limits.annualRate when the plan has one. Enterprise (no rate) is custom: null.
 */
export function monthlyCharge(
  plan: { perEmployeeRate: unknown; perExtraEmployeeRate: unknown; includedEmployees: number | null; limits: unknown },
  term: string,
  employees: number,
  customRate?: unknown,
): number | null {
  const limits = (plan.limits ?? {}) as { annualRate?: number };
  // A negotiated rate on the subscription beats the plan's own (it also covers employees above the cap).
  const custom = num(customRate as never);
  const rate = custom ?? (term === 'YEARLY' && limits.annualRate ? limits.annualRate : num(plan.perEmployeeRate as never));
  if (rate == null) return null;
  const cap = plan.includedEmployees ?? employees;
  const extraRate = custom ?? num(plan.perExtraEmployeeRate as never) ?? rate;
  const base = Math.min(employees, cap) * rate;
  return Math.round((base + Math.max(0, employees - cap) * extraRate) * 100) / 100;
}

/** How an organization's employee count sits against its plan's band, for the "over the plan's limit" warning. */
export function employeeLimit(plan: { includedEmployees: number | null; perExtraEmployeeRate: unknown }, employees: number, maxEmployees: number | null = null) {
  if (plan.includedEmployees == null && maxEmployees == null) return null;
  const included = plan.includedEmployees ?? maxEmployees!;
  // blockAt: the hard limit the Super Admin set on the subscription (HRMS refuses new employees beyond it); null = none.
  return { used: employees, included, overBy: Math.max(0, employees - included), hasOverageRate: plan.perExtraEmployeeRate != null, blockAt: maxEmployees };
}

/** A CSV/Excel cell that cannot run as a formula: text starting with = + - @ (or a tab / CR) gets a leading apostrophe. Numbers are left alone. */
export function csvSafe(v: unknown): string {
  const text = String(v ?? '');
  return typeof v === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** The next invoice number for a month: one more than the highest suffix already used (counting rows is not safe once any are deleted). */
export function nextInvoiceNumber(prefix: string, highestExisting: string | null | undefined): string {
  const used = highestExisting && highestExisting.startsWith(prefix) ? Number(highestExisting.slice(prefix.length)) : 0;
  return `${prefix}${String((Number.isFinite(used) ? used : 0) + 1).padStart(4, '0')}`;
}

  /** Amount and date filters shared by the payments list and its CSV export. Bad or empty values are ignored. */
export function paymentWhere(q: { status?: string; organizationId?: string; invoiceId?: string; minAmount?: string; maxAmount?: string; from?: string; to?: string }): Prisma.CcPaymentWhereInput {
  const amount: Prisma.DecimalFilter = {};
  if (q.minAmount && Number.isFinite(Number(q.minAmount))) amount.gte = Number(q.minAmount);
  if (q.maxAmount && Number.isFinite(Number(q.maxAmount))) amount.lte = Number(q.maxAmount);
  const created: Prisma.DateTimeFilter = {};
  const from = q.from ? new Date(q.from) : null;
  const to = q.to ? new Date(q.to) : null;
  if (from && !Number.isNaN(from.getTime())) created.gte = from;
  if (to && !Number.isNaN(to.getTime())) created.lte = new Date(to.getTime() + (q.to!.length <= 10 ? 86_399_999 : 0)); // a plain date means the whole day
  return {
    ...(q.status ? { status: q.status } : {}), ...(q.organizationId ? { organizationId: q.organizationId } : {}), ...(q.invoiceId ? { invoiceId: q.invoiceId } : {}),
    ...(Object.keys(amount).length ? { amount } : {}), ...(Object.keys(created).length ? { createdAt: created } : {}),
  };
}
