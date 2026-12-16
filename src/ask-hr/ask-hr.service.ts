// Purpose: "Ask HR" — answers a typed question from the company's own data, with no AI and nothing sent outside the server.
// Responsibilities: (1) the signed-in person's own leave balances, holidays and letters, (2) who is on leave today (managers/HR
//   only, within their scope), and (3) keyword search over the policy documents they are allowed to see, with a source and snippet.
// Important: every lookup runs as the asking user — policy visibility reuses DocumentsService.findActivePoliciesRaw, the
//   balances/letters are the caller's own, and the on-leave card is limited to a manager's direct reports. PDF text is read
//   once on first search and stored on the policy (contentText); '' means "tried, nothing readable" (e.g. a scanned PDF).
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Role, User } from '@prisma/client';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { PrivacyAuditService } from '../privacy/privacy-audit.service';
import { auditSensitive } from '../common/sensitive-audit';
import { EXTERNAL_URL_RE, extractPdfText } from './policy-text';
import { moduleEnabledFor } from '../module-access/module-gate';
import { todayInOrgTz } from '../common/org-date';
import { holidayYearOf, holidayYearRange, readHolidayYearStartMonth } from '../holidays/holiday-year';
import { EMPLOYEE_VISIBLE_STATUSES } from '../payroll/payroll.service';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { DocumentsService } from '../documents/documents.service';
import { LettersService } from '../letters/letters.service';
import { LeavesService } from '../leaves/leaves.service';
import { CompOffService } from '../comp-offs/comp-off.service';
import { LEAVE_TYPE_CODES } from '../common/reserved-codes';
import { describeHolidayDates, detectIntents, groupHolidays, periodLabel, usefulPolicyHits, searchPolicies, suggestionsFor, tokenize, toTsQuery, type AskIntent, type PolicyHit } from './ask-hr-logic';
import { isNoticePeriodQuestion, namedDisciplinaryLetter, noticeAnswer, type NoticeFacts } from './notice-period';
import { formatDateDisplay } from '../payroll/format-date';

type Actor = Omit<User, 'password'>;
const KEEP_QUERIES_DAYS = 90;
// "notice" and "period" are here because they are in letter names (Show-Cause Notice, Absconding Notice) without saying which is meant.
const GENERIC_NAME_WORDS = new Set(['leave', 'letter', 'certificate', 'holiday', 'day', 'policy', 'notice', 'period']);

type Line = { name: string; amount: number };

export type AskHrCard =
  | { kind: 'balance'; year: number; label?: string; start?: string; end?: string; items: Array<{ leaveType: string; available: number; used: number; pending: number }> }
  | { kind: 'holiday'; summary?: string; items: Array<{ name: string; date: string; dates: string[]; dateText: string }> }
  | { kind: 'letters'; items: Array<{ name: string; available: boolean; reason: string | null }> }
  | { kind: 'onLeave'; date: string; items: Array<{ name: string; from: string; to: string }> }
  | { kind: 'payroll'; items: Array<{ period: string; gross: number; deductions: number; net: number; status: string }>; latest: { period: string; earnings: Line[]; deductions: Line[] } | null }
  | { kind: 'policy'; hits: PolicyHit[]; unreadable: string[] }
  // A written answer from the person's records (the apps already show this kind). No sources = nothing was found.
  | { kind: 'answer'; answer: string; sources: string[] };

@Injectable()
export class AskHrService {
  private readonly logger = new Logger(AskHrService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly documentsService: DocumentsService,
    private readonly lettersService: LettersService,
    private readonly prisma: PrismaService,
    private readonly privacyAudit: PrivacyAuditService,
    private readonly leavesService: LeavesService,
    private readonly compOffService: CompOffService,
  ) {}

  async ask(question: string, actor: Actor, organizationId: string): Promise<{ question: string; cards: AskHrCard[] }> {
    const q = question.trim();
    const today = await this.orgToday(organizationId);
    // A notice period question is answered from records. It never picks letters, leave types or holidays by a shared word.
    const noticeQuestion = isNoticePeriodQuestion(q);
    const intents = detectIntents(q).filter((i) => !(noticeQuestion && i === 'letters'));
    const cards: AskHrCard[] = [];
    // A module the company switched off is skipped, same as its own screens are hidden.
    const on = (m: string) => moduleEnabledFor(organizationId, m);
    const terms = tokenize(q);
    // Beyond the trigger words: anything the question names that matches one of this person's records is shown too - a leave type
    // ("casual"), a holiday name ("diwali") or a letter ("offer") - so a plain one-word search still finds it.
    const has = (i: AskIntent) => intents.includes(i);
    // Words that appear in almost every leave/letter/holiday name ("Casual Leave", "Offer Letter") say nothing about which one is meant.
    const specific = noticeQuestion ? [] : terms.filter((t) => !GENERIC_NAME_WORDS.has(t));
    const hit = (names: string[]) => names.some((n) => specific.some((t) => n.toLowerCase().includes(t)));
    if (!has('balance') && (await on('module.leave'))) {
      const types = await this.scopedPrisma.leaveType.findMany({ where: { organizationId, isActive: true }, select: { name: true, code: true } });
      if (hit(types.flatMap((t) => [t.name, t.code]))) intents.push('balance');
    }
    if (!has('holiday')) {
      // This holiday year (the company's calendar year, or April-March etc.), found by date.
      const orgPolicies = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { policies: true } });
      const holidayStart = readHolidayYearStartMonth(orgPolicies?.policies);
      const holidayRange = holidayYearRange(holidayYearOf(today, holidayStart), holidayStart);
      const hs = await this.scopedPrisma.holiday.findMany({ where: { organizationId, date: { gte: holidayRange.from, lte: holidayRange.to } }, select: { name: true } });
      if (hit(hs.map((h) => h.name))) intents.push('holiday');
    }
    let letterCard: AskHrCard | null = null;
    const named = namedDisciplinaryLetter(q);
    let noSuchLetter: AskHrCard | null = null;
    if (!noticeQuestion && (await on('module.documents_letters'))) {
      if (named) {
        // A named disciplinary letter: that one only, from the person's own list (which already applies their permissions).
        const mine = (await this.lettersCard(actor, organizationId)) as Extract<AskHrCard, { kind: 'letters' }>;
        const matched = mine.items.filter((l) => named.name.test(l.name));
        if (matched.length) letterCard = { kind: 'letters', items: matched };
        else noSuchLetter = { kind: 'answer', answer: `No ${named.label} letter is available to you in My Letters.`, sources: [] };
      } else if (has('letters')) letterCard = await this.lettersCard(actor, organizationId);
      else {
        const all = (await this.lettersCard(actor, organizationId)) as Extract<AskHrCard, { kind: 'letters' }>;
        const matched = all.items.filter((l) => hit([l.name]));
        if (matched.length) letterCard = { kind: 'letters', items: matched };
      }
    }
    if (noticeQuestion) cards.push(await this.noticeCard(q, actor, organizationId));
    if (noSuchLetter) cards.push(noSuchLetter);
    // A pay question leads with the payslips, ahead of any letter whose name merely matches (e.g. "Salary Certificate").
    if (has('payroll') && (await on('module.payroll'))) cards.push(await this.payrollCard(actor, organizationId));
    if (has('balance') && (await on('module.leave'))) cards.push(await this.balanceCard(actor, organizationId));
    if (has('holiday')) cards.push(await this.holidayCard(q, actor, organizationId, today));
    if (letterCard) cards.push(letterCard);
    if (intents.includes('onLeave')) {
      const c = await this.onLeaveCard(actor, organizationId, today);
      if (c) cards.push(c);
    }
    const policy = await this.policyCard(q, actor, organizationId);
    // No raw table headers (a holiday list's "Sr.No. Date Day Description") and nothing that says nothing about the question.
    policy.hits = usefulPolicyHits(q, policy.hits);
    if (policy.hits.length || !cards.length) cards.push(policy);
    // Remember the question and whether anything was found, so HR can see what is missing (see insights()).
    const found = cards.some((c) => (c.kind === 'policy' ? c.hits.length > 0 : c.kind === 'answer' ? c.sources.length > 0 : true));
    void this.prisma.askHrQuery
      .create({ data: { organizationId, userId: actor.id, question: q.slice(0, 200), kinds: cards.map((c) => c.kind), answered: found } })
      .catch(() => undefined);
    return { question: q, cards };
  }

  /** The caller's own notice period, from their resignation if one is open, else the company default. Never anyone else's. */
  private async noticeCard(question: string, actor: Actor, organizationId: string): Promise<AskHrCard> {
    const [resignation, org] = await Promise.all([
      this.scopedPrisma.resignation.findFirst({
        where: { organizationId, employeeId: actor.id, status: { in: ['PENDING', 'APPROVED'] } },
        orderBy: { submittedOn: 'desc' },
        select: { status: true, noticePeriodDays: true, submittedOn: true },
      }),
      this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { policies: true } }),
    ]);
    const companyDefaultDays = Number((org?.policies as { defaultNoticeDays?: number } | null)?.defaultNoticeDays ?? 0) || 0;
    return {
      kind: 'answer',
      ...noticeAnswer(
        question,
        {
          resignation: resignation as NoticeFacts['resignation'],
          companyDefaultDays,
          onProbation: actor.employmentStatus === 'PROBATION' || actor.employmentStatus === 'EXTENDED_PROBATION',
        },
        (d) => formatDateDisplay(d, d),
      ),
    };
  }

  /** Today's date (YYYY-MM-DD) in the organization's own timezone, so "today" is right just after midnight in India too. */
  private async orgToday(organizationId: string): Promise<string> {
    const org = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
    return todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
  }

  /** The example questions for the search box, limited to what this company has switched on. */
  async suggestions(organizationId: string): Promise<string[]> {
    const [leave, payroll, letters] = await Promise.all([
      moduleEnabledFor(organizationId, 'module.leave'),
      moduleEnabledFor(organizationId, 'module.payroll'),
      moduleEnabledFor(organizationId, 'module.documents_letters'),
    ]);
    return suggestionsFor({ leave, payroll, letters });
  }

  /** The caller's own balances, from the same calculation as the Leave screen (GET /leaves/balance): the company's leave year
   *  (not the calendar year), with pending days held back and lapsed carried-in days left out. */
  private async balanceCard(actor: Actor, organizationId: string): Promise<AskHrCard> {
    const { balances, leaveYear } = await this.leavesService.getBalance(undefined, undefined, actor, organizationId);
    return {
      kind: 'balance',
      year: leaveYear.year,
      // The company's leave year as it reads ("2026-27" for April-March) and its first / last day, from the same calculation as the Leave screen.
      label: leaveYear.label,
      start: leaveYear.start,
      end: leaveYear.end,
      items: [
        ...balances.map((r) => ({ leaveType: r.leaveType.name, available: round(r.available), used: round(r.availed), pending: round(r.pending) })),
        ...(await this.compOffItem(actor, organizationId, leaveYear)),
      ],
    };
  }

  /** Comp Off has no yearly balance row, so the Leave screen's calculation leaves it out: its balance comes from the comp-off
   *  days earned and not yet taken (as on the Comp Off screen). Used is the comp-off leave approved in this leave year; pending is the
   *  comp-off leave applied for and not yet decided. Shown only when the company has Comp Off switched on and an active Comp Off type. */
  private async compOffItem(actor: Actor, organizationId: string, leaveYear: { start?: string; end?: string }) {
    if (!(await moduleEnabledFor(organizationId, 'module.feature_comp_off'))) return [];
    const type = await this.scopedPrisma.leaveType.findFirst({
      where: { organizationId, code: LEAVE_TYPE_CODES.COMPOFF, isActive: true },
      select: { id: true, name: true },
    });
    if (!type) return [];
    const [available, pending, used] = await Promise.all([
      this.compOffService.available(actor.id, organizationId),
      this.compOffService.pendingForEmployees([actor.id], organizationId),
      this.scopedPrisma.leave.aggregate({
        where: {
          organizationId,
          employeeId: actor.id,
          leaveTypeId: type.id,
          status: 'APPROVED',
          ...(leaveYear.start && leaveYear.end ? { startDate: { gte: leaveYear.start, lte: leaveYear.end } } : {}),
        },
        _sum: { totalDays: true },
      }),
    ]);
    return [{
      leaveType: type.name,
      available: round(available),
      used: round(used._sum.totalDays ?? 0),
      pending: round(pending.get(actor.id)?.leaveDays ?? 0),
    }];
  }

  /** The caller's own last 6 final payslips (locked or paid - the same ones they can open); never anyone else's, whatever the role. */
  private async payrollCard(actor: Actor, organizationId: string): Promise<AskHrCard> {
    const rows = await this.scopedPrisma.payrollRun.findMany({
      where: { organizationId, employeeId: actor.id, status: { in: EMPLOYEE_VISIBLE_STATUSES }, publishedAt: { not: null } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: 6,
      select: { month: true, year: true, earnings: true, deductions: true, grossSalary: true, totalDeductions: true, netPay: true, status: true, heldAt: true },
    });
    // Reading payslip figures here is recorded in the privacy audit, same as opening a payslip on the payroll screen.
    if (rows.length) {
      auditSensitive(this.privacyAudit, actor, { action: 'PAYSLIP_VIEWED_VIA_ASK_HR', category: 'PAYSLIP', targetUserId: actor.id, entity: 'PayrollRun', meta: { payslips: rows.length } });
    }
    const lines = (v: unknown): Line[] =>
      Array.isArray(v) ? v.filter((l) => l && typeof l.name === 'string' && Number(l.amount) !== 0).map((l) => ({ name: l.name, amount: round(Number(l.amount)) })) : [];
    return {
      kind: 'payroll',
      latest: rows[0] ? { period: periodLabel(rows[0].month, rows[0].year), earnings: lines(rows[0].earnings), deductions: lines(rows[0].deductions) } : null,
      items: rows.map((r) => ({
        period: periodLabel(r.month, r.year),
        gross: round(r.grossSalary),
        deductions: round(r.totalDeductions),
        net: round(r.netPay),
        status: r.status === 'PAID' ? 'Paid' : r.heldAt ? 'On hold' : 'Processed',
      })),
    };
  }

  private async holidayCard(q: string, actor: Actor, organizationId: string, today: string): Promise<AskHrCard> {
    // The company's HOLIDAY year (its own setting, separate from the leave year): this holiday year and the next, by date. The `year` column is
    // the calendar year of each date, so filtering on it would miss, say, a November holiday when asked in February of an April-March year.
    const orgRow = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { policies: true } });
    const startMonth = readHolidayYearStartMonth(orgRow?.policies);
    const thisYear = holidayYearOf(today, startMonth);
    const rows = await this.scopedPrisma.holiday.findMany({
      where: {
        organizationId,
        date: { gte: holidayYearRange(thisYear, startMonth).from, lte: holidayYearRange(thisYear + 1, startMonth).to },
        OR: [{ departmentId: null }, ...(actor.departmentId ? [{ departmentId: actor.departmentId }] : [])],
      },
      orderBy: { date: 'asc' },
      select: { name: true, date: true },
    });
    const terms = tokenize(q).filter((t) => t !== 'holiday');
    const named = terms.length ? rows.filter((h) => terms.some((t) => h.name.toLowerCase().includes(t))) : [];
    // One entry per holiday with all its dates (the same day listed for the company and for a department is one date), dates in the
    // app's DD-MM-YYYY format. A date-only value, so no time zone can move it.
    const groups = groupHolidays(named.length ? named : rows.filter((h) => h.date >= today)).slice(0, 8);
    const fmt = (ymd: string) => formatDateDisplay(ymd);
    const items = groups.map((g) => ({ name: g.name, date: g.date, dates: g.dates, dateText: describeHolidayDates(g.dates, fmt) }));
    // For a question that names a holiday: say plainly whether it is one, and when.
    const summary = named.length ? items.map((i) => `${i.name} is a holiday: ${i.dateText}.`).join(' ') : undefined;
    return { kind: 'holiday', ...(summary ? { summary } : {}), items };
  }

  private async lettersCard(actor: Actor, organizationId: string): Promise<AskHrCard> {
    const list = await this.lettersService.listForEmployee(actor.id, actor, organizationId);
    return {
      kind: 'letters',
      items: list.map((l) => ({ name: l.name, available: l.unlocked, reason: l.reason })),
    };
  }

  private async onLeaveCard(actor: Actor, organizationId: string, date: string): Promise<AskHrCard | null> {
    if (actor.role === Role.EMPLOYEE) return null;
    const rows = await this.scopedPrisma.leave.findMany({
      where: {
        organizationId,
        status: 'APPROVED',
        startDate: { lte: date },
        endDate: { gte: date },
        ...(actor.role === Role.MANAGER ? { employee: { reportingManagerId: actor.id } } : {}),
      },
      include: { employee: { select: { name: true } } },
      take: 50,
    });
    return {
      kind: 'onLeave',
      date,
      items: rows.map((r) => ({ name: r.employee.name, from: r.startDate, to: r.endDate })),
    };
  }

  private async policyCard(q: string, actor: Actor, organizationId: string): Promise<Extract<AskHrCard, { kind: 'policy' }>> {
    // Only read the policies that can matter: the database word index picks those containing the question's words, plus the
    // ones with no text yet (read on demand) or no readable text (listed as not searchable).
    const tsq = toTsQuery(q);
    const ids = (
      await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM policy_documents
        WHERE "organizationId" = ${organizationId} AND "isPublished" = true
          AND ("contentText" IS NULL OR "contentText" = ''
               OR (${tsq}::text IS NOT NULL AND "contentSearch" @@ to_tsquery('simple', ${tsq}::text)))`
    ).map((r) => r.id);
    // Visibility still decides which of those this person may see.
    const policies = ids.length ? await this.documentsService.findActivePoliciesRaw(actor, organizationId, ids) : [];
    const unreadable: string[] = [];
    const withText: Array<{ id: string; title: string; contentText: string | null; updatedAt: Date }> = [];
    for (const p of policies) {
      let text = p.contentText;
      if (text === null && p.docType === 'PDF' && !EXTERNAL_URL_RE.test(p.fileUrl)) {
        text = await this.extractAndStore(p.id, p.fileUrl, organizationId);
      }
      if (!text) unreadable.push(p.title);
      withText.push({ id: p.id, title: p.title, contentText: text, updatedAt: p.updatedAt });
    }
    return { kind: 'policy', hits: searchPolicies(q, withText), unreadable };
  }

  /** Policies uploaded before text was read at upload time: read the PDF now and keep it. '' = nothing readable (e.g. scanned). */
  private async extractAndStore(id: string, fileUrl: string, organizationId: string): Promise<string> {
    const text = await extractPdfText(fileUrl);
    await this.scopedPrisma.policyDocument.updateMany({ where: { id, organizationId }, data: { contentText: text } });
    return text;
  }

  /** HR/Admin view: how many questions came in over the last 30 days, how many found nothing, and the most common of each. */
  async insights(organizationId: string) {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const rows = await this.prisma.askHrQuery.findMany({
      where: { organizationId, createdAt: { gte: since } },
      select: { question: true, answered: true },
      take: 5000,
    });
    const tally = (answered: boolean) => {
      const m = new Map<string, { question: string; count: number }>();
      for (const r of rows.filter((x) => x.answered === answered)) {
        const key = tokenize(r.question).sort().join(' ') || r.question.toLowerCase();
        const e = m.get(key);
        if (e) e.count += 1;
        else m.set(key, { question: r.question, count: 1 });
      }
      return [...m.values()].sort((a, b) => b.count - a.count).slice(0, 15);
    };
    const unanswered = rows.filter((r) => !r.answered).length;
    return { days: 30, total: rows.length, unanswered, topUnanswered: tally(false), topAsked: tally(true) };
  }

  /** Questions are kept for 90 days only. */
  @Cron('30 3 * * *')
  async purgeOld() {
    try {
      await this.prisma.askHrQuery.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_QUERIES_DAYS * 24 * 3600 * 1000) } } });
    } catch (err) {
      this.logger.warn(`Ask HR purge failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const round = (n: number) => Math.round(n * 100) / 100;
