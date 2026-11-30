// Purpose: the dated roster. People who plan shifts (managers for their own team, HR and Admin for everyone) draft entries and publish them;
//   an employee reads only their own published entries.
// Important: this is separate from the department's usual shift (attendance rules still use that). Who may plan whom follows the same
//   "people you look after" rule as the Field Team lists (never yourself unless you are unscoped, i.e. Admin / HR with no department).
//   Editing a published entry keeps it published and tells the employee; clearing one does too. Nothing is generated from the usual shift.
import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { NotificationCategory, Prisma, Role, type User } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { lookedAfterScope } from '../common/dept-scope';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { assertNoRepeats, assertRange, entryData, MAX_ENTRIES_PER_REQUEST, rosterState, type EntryInput } from './roster-logic';
import { BadRequestException } from '@nestjs/common';
import { formatDateDisplay } from '../payroll/format-date';

type Actor = Omit<User, 'password'>;

const PLANNER_ROLES: Role[] = [Role.ADMIN, Role.HR, Role.MANAGER];
const shape = (e: { id: string; employeeId: string; date: string; kind: string; label: string | null; startTime: string | null; endTime: string | null; breakMinutes: number | null; note: string | null; publishedAt: Date | null }) => ({
  id: e.id, employeeId: e.employeeId, date: e.date, kind: e.kind, label: e.label, startTime: e.startTime, endTime: e.endTime, breakMinutes: e.breakMinutes, note: e.note, published: !!e.publishedAt,
});

@Injectable()
export class RosterService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: ExtendedPrismaClient,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditLogService,
  ) {}

  /** The signed-in person's own roster for a period: published entries only, and what to tell them when there are none. */
  async mine(actor: Actor, from: string, to: string) {
    assertRange(from, to);
    const where = { organizationId: actor.organizationId, employeeId: actor.id, date: { gte: from, lte: to } };
    const [published, drafts] = await Promise.all([
      this.db.rosterEntry.findMany({ where: { ...where, publishedAt: { not: null } }, orderBy: { date: 'asc' } }),
      this.db.rosterEntry.count({ where: { ...where, publishedAt: null } }),
    ]);
    return { from, to, state: rosterState(published.length, drafts), entries: published.map(shape) };
  }

  /** People this planner may plan for: null = everyone in the company, else a list of ids. */
  private async scopeOf(actor: Actor): Promise<string[] | null> {
    if (!PLANNER_ROLES.includes(actor.role)) throw new ForbiddenException('Only managers, HR and Admin can plan a roster.');
    return lookedAfterScope(this.db, actor, actor.organizationId);
  }

  private assertInScope(scope: string[] | null, employeeId: string) {
    if (scope !== null && !scope.includes(employeeId)) throw new ForbiddenException('You can only plan the roster of people who report to you.');
  }

  /** The roster of the people in the planner's scope (drafts included), optionally for one person. */
  async team(actor: Actor, from: string, to: string, employeeId?: string) {
    assertRange(from, to);
    const scope = await this.scopeOf(actor);
    if (employeeId) this.assertInScope(scope, employeeId);
    const entries = await this.db.rosterEntry.findMany({
      where: {
        organizationId: actor.organizationId,
        date: { gte: from, lte: to },
        ...(employeeId ? { employeeId } : scope ? { employeeId: { in: scope } } : {}),
      },
      include: { employee: { select: { name: true, employeeId: true } } },
      orderBy: [{ date: 'asc' }, { employeeId: 'asc' }],
    });
    return { from, to, entries: entries.map((e) => ({ ...shape(e), employeeName: e.employee.name, employeeCode: e.employee.employeeId })) };
  }

  /** Creates or changes entries (drafts). One refused entry refuses the whole request, so a roster is never half saved. */
  async save(actor: Actor, entries: EntryInput[]) {
    if (entries.length === 0 || entries.length > MAX_ENTRIES_PER_REQUEST) throw new BadRequestException(`Send between 1 and ${MAX_ENTRIES_PER_REQUEST} entries at a time.`);
    assertNoRepeats(entries);
    const data = entries.map((e) => ({ input: e, data: entryData(e) }));
    const scope = await this.scopeOf(actor);
    const ids = [...new Set(entries.map((e) => e.employeeId))];
    ids.forEach((id) => this.assertInScope(scope, id));
    const people = await this.db.user.findMany({ where: { id: { in: ids }, organizationId: actor.organizationId }, select: { id: true, name: true, isActive: true } });
    if (people.length !== ids.length) throw new NotFoundException('One of the people does not exist.');
    const inactive = people.find((p) => !p.isActive);
    if (inactive) throw new BadRequestException(`${inactive.name} is not an active employee.`);

    const changedPublished = new Map<string, string[]>();
    const existing = await this.db.rosterEntry.findMany({
      where: { organizationId: actor.organizationId, OR: data.map((d) => ({ employeeId: d.input.employeeId, date: d.input.date })) },
    });
    const byKey = new Map(existing.map((e) => [`${e.employeeId}|${e.date}`, e]));
    let created = 0;
    let updated = 0;
    for (const { input, data: d } of data) {
      const was = byKey.get(`${input.employeeId}|${input.date}`);
      const { count } = await this.db.rosterEntry.updateMany({
        where: { organizationId: actor.organizationId, employeeId: input.employeeId, date: input.date },
        data: d,
      });
      if (count > 0) {
        updated += 1;
        if (was?.publishedAt) changedPublished.set(input.employeeId, [...(changedPublished.get(input.employeeId) ?? []), input.date]);
        continue;
      }
      try {
        await this.db.rosterEntry.create({ data: { organizationId: actor.organizationId, employeeId: input.employeeId, date: input.date, createdById: actor.id, ...d } });
        created += 1;
      } catch (err) {
        // Two planners saved the same day at the same moment: the second one changes what the first created.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
        await this.db.rosterEntry.updateMany({ where: { organizationId: actor.organizationId, employeeId: input.employeeId, date: input.date }, data: d });
        updated += 1;
      }
    }
    // A day the employee can already see was changed: tell them.
    await this.tell([...changedPublished].map(([employeeId, dates]) => ({
      employeeId, title: 'Your roster was changed',
      message: `Your roster changed for ${dates.sort().map((x) => formatDateDisplay(x)).join(', ')}. Check it in Attendance > Roster.`,
    })), actor);
    return { created, updated };
  }

  /** Publishes the drafts in a period (for the given people, else everyone in scope) and tells each employee once. */
  async publish(actor: Actor, from: string, to: string, employeeIds?: string[]) {
    assertRange(from, to);
    const scope = await this.scopeOf(actor);
    employeeIds?.forEach((id) => this.assertInScope(scope, id));
    const where: Prisma.RosterEntryWhereInput = {
      organizationId: actor.organizationId,
      date: { gte: from, lte: to },
      publishedAt: null,
      ...(employeeIds ? { employeeId: { in: employeeIds } } : scope ? { employeeId: { in: scope } } : {}),
    };
    const drafts = await this.db.rosterEntry.findMany({ where, select: { id: true, employeeId: true } });
    if (drafts.length === 0) return { published: 0, employees: 0 };
    // Guarded by "still a draft", so two people publishing together publish (and tell) each entry once.
    const { count } = await this.db.rosterEntry.updateMany({
      where: { ...where, id: { in: drafts.map((d) => d.id) } },
      data: { publishedAt: new Date(), publishedById: actor.id },
    });
    const employees = [...new Set(drafts.map((d) => d.employeeId))];
    if (count > 0) {
      await this.tell(employees.map((employeeId) => ({
        employeeId, title: 'Your roster is published',
        message: `Your roster for ${formatDateDisplay(from)} to ${formatDateDisplay(to)} is ready. Check it in Attendance > Roster.`,
      })), actor);
      await this.audit.log({ actorId: actor.id, action: 'ROSTER_PUBLISHED', module: 'ATTENDANCE', organizationId: actor.organizationId, details: { from, to, entries: count, employees: employees.length } });
    }
    return { published: count, employees: employees.length };
  }

  /** Removes one person's entry for a day. */
  async clear(actor: Actor, employeeId: string, date: string) {
    const scope = await this.scopeOf(actor);
    this.assertInScope(scope, employeeId);
    const entry = await this.db.rosterEntry.findFirst({ where: { organizationId: actor.organizationId, employeeId, date } });
    if (!entry) throw new NotFoundException('There is no roster entry for that person and day.');
    const { count } = await this.db.rosterEntry.deleteMany({ where: { id: entry.id, organizationId: actor.organizationId } });
    if (count > 0 && entry.publishedAt) {
      await this.tell([{ employeeId, title: 'Your roster was changed', message: `Your roster entry for ${formatDateDisplay(date)} was removed. Check it in Attendance > Roster.` }], actor);
    }
    return { removed: count };
  }

  private async tell(items: { employeeId: string; title: string; message: string }[], actor: Actor) {
    await this.notifications.createMany(
      items.filter((i) => i.employeeId !== actor.id).map((i) => ({ organizationId: actor.organizationId, userId: i.employeeId, title: i.title, message: i.message, category: NotificationCategory.ATTENDANCE })),
    );
  }
}
