import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { RosterService } from './roster.service';

jest.mock('../common/dept-scope', () => ({ lookedAfterScope: jest.fn() }));
import { lookedAfterScope } from '../common/dept-scope';

type Row = Record<string, any>;
const actor = (role: Role, id = 'm1') => ({ id, role, organizationId: 'o1', name: 'Planner' }) as never;

function build(opts: { rows?: Row[]; people?: Row[] } = {}) {
  const rows: Row[] = opts.rows ?? [];
  const match = (r: Row, w: Row) => Object.entries(w).every(([k, v]) => {
    if (k === 'OR') return (v as Row[]).some((o) => match(r, o));
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
    if (v && typeof v === 'object' && ('gte' in v || 'lte' in v)) return (v.gte === undefined || r[k] >= v.gte) && (v.lte === undefined || r[k] <= v.lte);
    if (v && typeof v === 'object' && 'not' in v) return r[k] !== v.not;
    return r[k] === v;
  });
  const db: Row = {
    rosterEntry: {
      findMany: jest.fn(async ({ where }: Row) => rows.filter((r) => match(r, where)).map((r) => ({ ...r, employee: { name: 'Emp', employeeId: 'E1' } }))),
      findFirst: jest.fn(async ({ where }: Row) => rows.find((r) => match(r, where)) ?? null),
      count: jest.fn(async ({ where }: Row) => rows.filter((r) => match(r, where)).length),
      updateMany: jest.fn(async ({ where, data }: Row) => { const hit = rows.filter((r) => match(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; }),
      create: jest.fn(async ({ data }: Row) => { rows.push({ id: `r${rows.length + 1}`, publishedAt: null, ...data }); }),
      deleteMany: jest.fn(async ({ where }: Row) => { const hit = rows.filter((r) => match(r, where)); hit.forEach((r) => rows.splice(rows.indexOf(r), 1)); return { count: hit.length }; }),
    },
    user: { findMany: jest.fn(async ({ where }: Row) => (opts.people ?? []).filter((p) => where.id.in.includes(p.id))) },
  };
  const notifications = { createMany: jest.fn(async () => undefined) };
  const audit = { log: jest.fn(async () => undefined) };
  return { svc: new RosterService(db as never, notifications as never, audit as never), rows, db, notifications, audit };
}
const people = [{ id: 'e1', name: 'One', isActive: true }, { id: 'e2', name: 'Two', isActive: true }, { id: 'gone', name: 'Gone', isActive: false }];
const shift = (employeeId: string, date: string) => ({ employeeId, date, kind: 'SHIFT' as const, startTime: '09:00', endTime: '18:00' });
const lookedAfter = lookedAfterScope as jest.Mock;

describe('an employee reading their own roster', () => {
  it('sees only their own PUBLISHED entries, and says what is going on when there are none', async () => {
    const rows = [
      { id: '1', organizationId: 'o1', employeeId: 'e1', date: '2027-01-04', kind: 'SHIFT', publishedAt: new Date() },
      { id: '2', organizationId: 'o1', employeeId: 'e1', date: '2027-01-05', kind: 'SHIFT', publishedAt: null },
      { id: '3', organizationId: 'o1', employeeId: 'other', date: '2027-01-04', kind: 'SHIFT', publishedAt: new Date() },
    ];
    const { svc } = build({ rows });
    const mine = await svc.mine(actor(Role.EMPLOYEE, 'e1'), '2027-01-04', '2027-01-10');
    expect(mine.state).toBe('PUBLISHED');
    expect(mine.entries.map((e) => e.id)).toEqual(['1']);
    // A period with only drafts: the content stays hidden, only that a roster is coming.
    const draftsOnly = await svc.mine(actor(Role.EMPLOYEE, 'e1'), '2027-01-05', '2027-01-05');
    expect(draftsOnly).toMatchObject({ state: 'NOT_PUBLISHED', entries: [] });
    expect((await svc.mine(actor(Role.EMPLOYEE, 'e1'), '2027-02-01', '2027-02-07')).state).toBe('NONE');
  });
  it('asks the database for this person and organisation only', async () => {
    const { svc, db } = build();
    await svc.mine(actor(Role.EMPLOYEE, 'e1'), '2027-01-04', '2027-01-10');
    for (const call of db.rosterEntry.findMany.mock.calls) expect(call[0].where).toMatchObject({ organizationId: 'o1', employeeId: 'e1' });
  });
  it('refuses a range over the limit', async () => {
    await expect(build().svc.mine(actor(Role.EMPLOYEE, 'e1'), '2027-01-01', '2027-06-01')).rejects.toThrow('at most');
  });
});

describe('planning', () => {
  beforeEach(() => lookedAfter.mockReset());
  it('an employee cannot plan, read the team roster, publish or clear', async () => {
    const { svc } = build({ people });
    const emp = actor(Role.EMPLOYEE, 'e1');
    await expect(svc.save(emp, [shift('e2', '2027-01-04')])).rejects.toThrow(ForbiddenException);
    await expect(svc.team(emp, '2027-01-04', '2027-01-10')).rejects.toThrow(ForbiddenException);
    await expect(svc.publish(emp, '2027-01-04', '2027-01-10')).rejects.toThrow(ForbiddenException);
    await expect(svc.clear(emp, 'e2', '2027-01-04')).rejects.toThrow(ForbiddenException);
  });
  it('a manager plans their own reportees only, and nothing is saved when one entry is outside their team', async () => {
    lookedAfter.mockResolvedValue(['e1']);
    const { svc, rows } = build({ people });
    await expect(svc.save(actor(Role.MANAGER), [shift('e1', '2027-01-04'), shift('e2', '2027-01-04')])).rejects.toThrow('report to you');
    expect(rows).toHaveLength(0);
    expect(await svc.save(actor(Role.MANAGER), [shift('e1', '2027-01-04')])).toEqual({ created: 1, updated: 0 });
  });
  it('Admin / HR (no scope) plan anyone, but never an inactive or unknown person', async () => {
    lookedAfter.mockResolvedValue(null);
    const { svc } = build({ people });
    expect((await svc.save(actor(Role.ADMIN), [shift('e1', '2027-01-04'), shift('e2', '2027-01-04')])).created).toBe(2);
    await expect(svc.save(actor(Role.ADMIN), [shift('gone', '2027-01-04')])).rejects.toThrow('not an active');
    await expect(svc.save(actor(Role.ADMIN), [shift('nobody', '2027-01-04')])).rejects.toThrow(NotFoundException);
  });
  it('saving the same day again changes the entry instead of adding one, and a repeat inside one request is refused', async () => {
    lookedAfter.mockResolvedValue(null);
    const { svc, rows } = build({ people });
    await svc.save(actor(Role.ADMIN), [shift('e1', '2027-01-04')]);
    expect(await svc.save(actor(Role.ADMIN), [{ ...shift('e1', '2027-01-04'), startTime: '10:00', endTime: '19:00' }])).toEqual({ created: 0, updated: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ startTime: '10:00', endTime: '19:00' });
    await expect(svc.save(actor(Role.ADMIN), [shift('e1', '2027-01-05'), shift('e1', '2027-01-05')])).rejects.toThrow('twice');
  });
  it('refuses an invalid entry before touching anything', async () => {
    lookedAfter.mockResolvedValue(null);
    const { svc, db } = build({ people });
    await expect(svc.save(actor(Role.ADMIN), [{ employeeId: 'e1', date: '2027-01-04', kind: 'SHIFT' }])).rejects.toThrow('start and an end time');
    expect(db.rosterEntry.create).not.toHaveBeenCalled();
  });
  it('a team query for someone outside the scope is refused', async () => {
    lookedAfter.mockResolvedValue(['e1']);
    await expect(build({ people }).svc.team(actor(Role.MANAGER), '2027-01-04', '2027-01-10', 'e2')).rejects.toThrow('report to you');
  });
});

describe('publishing, changing and clearing', () => {
  beforeEach(() => { lookedAfter.mockReset(); lookedAfter.mockResolvedValue(null); });
  const draft = (id: string, employeeId: string, date: string, publishedAt: Date | null = null) => ({ id, organizationId: 'o1', employeeId, date, kind: 'SHIFT', publishedAt });
  it('publishes the drafts in the period once, tells each employee once, and records it', async () => {
    const { svc, rows, notifications, audit } = build({ people, rows: [draft('1', 'e1', '2027-01-04'), draft('2', 'e1', '2027-01-05'), draft('3', 'e2', '2027-01-04'), draft('4', 'e2', '2027-02-01')] });
    expect(await svc.publish(actor(Role.ADMIN), '2027-01-04', '2027-01-10')).toEqual({ published: 3, employees: 2 });
    expect(rows.filter((r) => r.publishedAt).map((r) => r.id).sort()).toEqual(['1', '2', '3']);
    const sent = (notifications.createMany.mock.calls[0] as unknown as [{ userId: string }[]])[0];
    expect(sent.map((n) => n.userId).sort()).toEqual(['e1', 'e2']);
    expect(audit.log).toHaveBeenCalledTimes(1);
    // Nothing left to publish: no second notice, no second audit entry.
    expect(await svc.publish(actor(Role.ADMIN), '2027-01-04', '2027-01-10')).toEqual({ published: 0, employees: 0 });
    expect(notifications.createMany).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledTimes(1);
  });
  it('a manager publishes only their own people, and cannot name someone else', async () => {
    lookedAfter.mockResolvedValue(['e1']);
    const { svc, rows } = build({ people, rows: [draft('1', 'e1', '2027-01-04'), draft('3', 'e2', '2027-01-04')] });
    await expect(svc.publish(actor(Role.MANAGER), '2027-01-04', '2027-01-10', ['e2'])).rejects.toThrow('report to you');
    expect((await svc.publish(actor(Role.MANAGER), '2027-01-04', '2027-01-10')).published).toBe(1);
    expect(rows.find((r) => r.id === '3')!.publishedAt).toBeNull();
  });
  it('changing a published day keeps it published and tells the employee; changing a draft tells nobody', async () => {
    const { svc, rows, notifications } = build({ people, rows: [draft('1', 'e1', '2027-01-04', new Date()), draft('2', 'e1', '2027-01-05')] });
    await svc.save(actor(Role.ADMIN), [{ ...shift('e1', '2027-01-04'), startTime: '11:00', endTime: '20:00' }]);
    expect(rows.find((r) => r.id === '1')!.publishedAt).not.toBeNull();
    expect(notifications.createMany).toHaveBeenCalledTimes(1);
    notifications.createMany.mockClear();
    await svc.save(actor(Role.ADMIN), [{ ...shift('e1', '2027-01-05'), startTime: '11:00', endTime: '20:00' }]);
    expect((notifications.createMany.mock.calls[0] as unknown as [unknown[]])[0]).toEqual([]);
  });
  it('does not notify the planner about their own change', async () => {
    const { svc, notifications } = build({ people: [{ id: 'adm', name: 'Admin', isActive: true }], rows: [draft('1', 'adm', '2027-01-04', new Date())] });
    await svc.save(actor(Role.ADMIN, 'adm'), [{ ...shift('adm', '2027-01-04'), startTime: '11:00', endTime: '20:00' }]);
    expect((notifications.createMany.mock.calls[0] as unknown as [unknown[]])[0]).toEqual([]);
  });
  it('clearing removes the entry, tells the employee only if they could see it, and refuses a missing entry', async () => {
    const { svc, rows, notifications } = build({ people, rows: [draft('1', 'e1', '2027-01-04', new Date()), draft('2', 'e1', '2027-01-05')] });
    expect(await svc.clear(actor(Role.ADMIN), 'e1', '2027-01-04')).toEqual({ removed: 1 });
    expect(notifications.createMany).toHaveBeenCalledTimes(1);
    notifications.createMany.mockClear();
    await svc.clear(actor(Role.ADMIN), 'e1', '2027-01-05');
    expect(notifications.createMany).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
    await expect(svc.clear(actor(Role.ADMIN), 'e1', '2027-01-06')).rejects.toThrow(NotFoundException);
  });
});
