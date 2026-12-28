import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { ipAllowed, sha256Hex } from './agent-key.guard';
import {
  BiometricSyncService,
  newActivationCode,
  normalizeActivationCode,
  validateCron,
} from './biometric-sync.service';

// The real services pull in ESM-only packages Jest does not transform; these tests pass stand-ins anyway.
jest.mock('../attendance/attendance.service', () => ({
  AttendanceService: class {},
}));
jest.mock('../audit-log/audit-log.service', () => ({
  AuditLogService: class {},
}));

const ORG = 'org-1';

type Raw = {
  id: string;
  deviceUserId: string;
  deviceId: string;
  direction: string | null;
  punchTime: Date;
};

// An in-memory stand-in for the few Prisma calls the service makes.
function make(opts: {
  raws?: Raw[];
  mappings?: { deviceUserId: string; employeeId: string }[];
  users?: { id: string; employeeId: string }[];
  record?: jest.Mock;
  createManyCount?: number;
}) {
  const rows = (opts.raws ?? []).map((r) => ({
    ...r,
    status: 'PENDING',
    processedAt: null as Date | null,
  }));
  const updates: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }[] = [];
  const raw = {
    findMany: jest.fn(async ({ where }: { where: { status: string } }) =>
      rows.filter((r) => r.status === where.status && r.processedAt === null),
    ),
    updateMany: jest.fn(
      async (args: {
        where: { id: string | { in: string[] } };
        data: Record<string, unknown>;
      }) => {
        updates.push(args);
        const ids =
          typeof args.where.id === 'string'
            ? [args.where.id]
            : (args.where.id?.in ?? []);
        let count = 0;
        for (const r of rows) {
          if (!ids.includes(r.id)) continue;
          // A claim only succeeds on a row nobody has claimed yet.
          if ('processedAt' in args.where && r.processedAt !== null) continue;
          Object.assign(r, args.data);
          count++;
        }
        return { count };
      },
    ),
    createMany: jest
      .fn()
      .mockResolvedValue({ count: opts.createManyCount ?? 0 }),
  };
  const scoped = {
    biometricRawPunch: raw,
    biometricDeviceMapping: {
      findMany: jest.fn().mockResolvedValue(opts.mappings ?? []),
    },
    user: {
      findMany: jest.fn(
        async ({ where }: { where: { employeeId: { in: string[] } } }) =>
          (opts.users ?? []).filter((u) =>
            where.employeeId.in.includes(u.employeeId),
          ),
      ),
    },
  };
  const prisma = {
    biometricAgent: { update: jest.fn().mockResolvedValue({}) },
  };
  const record =
    opts.record ??
    jest.fn(async (_org: string, items: unknown[]) =>
      items.map((_, i) => ({ ok: true, punchId: `p${i}` })),
    );
  const svc = new BiometricSyncService(
    scoped as never,
    prisma as never,
    { recordBiometricPunches: record } as never,
    { log: jest.fn() } as never,
  );
  return { svc, rows, record, raw, prisma };
}

const at = (iso: string) => new Date(iso);

describe('BiometricSyncService.processPending', () => {
  it('matches by mapping first, then by employee code, and keeps the rest as UNMAPPED', async () => {
    const { svc, rows, record } = make({
      raws: [
        {
          id: 'r1',
          deviceUserId: '1012',
          deviceId: '1',
          direction: 'IN',
          punchTime: at('2026-12-15T03:30:00Z'),
        },
        {
          id: 'r2',
          deviceUserId: 'EMP0012',
          deviceId: '1',
          direction: null,
          punchTime: at('2026-12-15T12:30:00Z'),
        },
        {
          id: 'r3',
          deviceUserId: '9999',
          deviceId: '1',
          direction: null,
          punchTime: at('2026-12-15T04:00:00Z'),
        },
      ],
      mappings: [{ deviceUserId: '1012', employeeId: 'user-a' }],
      users: [{ id: 'user-b', employeeId: 'EMP0012' }],
    });

    expect(await svc.processPending(ORG)).toEqual({
      processed: 2,
      unmapped: 1,
      rejected: 0,
    });

    const items = record.mock.calls[0][1] as {
      employeeId: string;
      rawPayload: { biometricRawPunchId: string };
    }[];
    expect(items.map((i) => i.employeeId)).toEqual(['user-a', 'user-b']);
    expect(items[0].rawPayload.biometricRawPunchId).toBe('r1');
    expect(rows.find((r) => r.id === 'r1')).toMatchObject({
      status: 'PROCESSED',
      punchId: 'p0',
    });
    expect(rows.find((r) => r.id === 'r3')).toMatchObject({
      status: 'UNMAPPED',
    });
  });

  it('marks a punch the attendance checks refuse as REJECTED, with the reason', async () => {
    const record = jest
      .fn()
      .mockResolvedValue([{ ok: false, reason: 'This employee is inactive.' }]);
    const { svc, rows } = make({
      raws: [
        {
          id: 'r1',
          deviceUserId: 'EMP1',
          deviceId: '',
          direction: null,
          punchTime: at('2026-12-15T03:30:00Z'),
        },
      ],
      users: [{ id: 'u1', employeeId: 'EMP1' }],
      record,
    });
    expect(await svc.processPending(ORG)).toEqual({
      processed: 0,
      unmapped: 0,
      rejected: 1,
    });
    expect(rows[0]).toMatchObject({
      status: 'REJECTED',
      reason: 'This employee is inactive.',
    });
  });

  it('skips rows another server already claimed', async () => {
    const { svc, rows, record } = make({
      raws: [
        {
          id: 'r1',
          deviceUserId: 'EMP1',
          deviceId: '',
          direction: null,
          punchTime: at('2026-12-15T03:30:00Z'),
        },
      ],
      users: [{ id: 'u1', employeeId: 'EMP1' }],
    });
    rows[0].processedAt = new Date(); // claimed elsewhere
    await svc.processPending(ORG);
    expect(record).not.toHaveBeenCalled();
  });
});

describe('BiometricSyncService.ingest', () => {
  const agent = {
    id: 'a1',
    organizationId: ORG,
    enabled: true,
    agentVersion: null,
  } as never;

  it('stores punches, drops impossible times, and reports duplicates', async () => {
    const { svc, raw } = make({ createManyCount: 1 });
    jest.spyOn(svc, 'processInBackground').mockImplementation(() => {});
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const res = await svc.ingest(agent, {
      punches: [
        { deviceUserId: ' 1012 ', punchTime: recent, deviceId: '1' },
        { deviceUserId: '1012', punchTime: recent, deviceId: '1' },
        { deviceUserId: '1013', punchTime: future },
      ],
    });
    expect(res).toEqual({
      received: 3,
      inserted: 1,
      duplicates: 1,
      rejected: 1,
    });
    const data = raw.createMany.mock.calls[0][0].data as {
      organizationId: string;
      deviceUserId: string;
    }[];
    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({
      organizationId: ORG,
      deviceUserId: '1012',
    });
    expect(svc.processInBackground).toHaveBeenCalledWith(ORG);
  });

  it('refuses punches while sync is turned off', async () => {
    const { svc } = make({});
    await expect(
      svc.ingest({ ...(agent as object), enabled: false } as never, {
        punches: [],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('validateCron', () => {
  it('accepts a 5-field schedule and normalises spaces', () => {
    expect(validateCron(' 0  10,14,19 * * * ')).toBe('0 10,14,19 * * *');
  });
  it('refuses 6-field and invalid schedules', () => {
    expect(() => validateCron('0 0 10 * * *')).toThrow(BadRequestException);
    expect(() => validateCron('0 25 * * *')).toThrow(BadRequestException);
  });
});

// A service whose unscoped biometricAgent table is one in-memory row.
function makeAgentStore(row: Record<string, unknown>) {
  const audit = { log: jest.fn() };
  const matches = (where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR')
        return (v as Record<string, unknown>[]).some((w) => matches(w));
      if (v && typeof v === 'object' && 'lt' in v)
        return row[k] instanceof Date && row[k] < (v as { lt: Date }).lt;
      return row[k] === v;
    });
  const prisma = {
    organization: {
      findUnique: jest.fn().mockResolvedValue({ name: 'Acme Pvt Ltd' }),
    },
    biometricAgent: {
      update: jest.fn(async ({ data }: { data: object }) =>
        Object.assign(row, data),
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: object;
        }) => {
          if (!matches(where)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      ),
      findUnique: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          matches(where) ? { ...row } : null,
      ),
    },
  };
  const scoped = { biometricSyncLog: { create: jest.fn() } };
  const svc = new BiometricSyncService(
    scoped as never,
    prisma as never,
    {} as never,
    audit as never,
  );
  return { svc, row, audit };
}

describe('BiometricSyncService.report (sync from the last sync date)', () => {
  it('moves the watermark forward on SUCCESS only, never backwards or past now', async () => {
    const t1 = new Date('2026-12-10T10:00:00Z');
    const { svc, row } = makeAgentStore({ id: 'a1', syncedThrough: t1 });
    const agent = row as never;

    await svc.report(agent, {
      status: 'FAILED',
      syncedThrough: '2026-12-12T10:00:00.000Z',
    });
    expect(row.syncedThrough).toEqual(t1);

    await svc.report(agent, {
      status: 'SUCCESS',
      syncedThrough: '2026-12-09T10:00:00.000Z',
    });
    expect(row.syncedThrough).toEqual(t1);

    await svc.report(agent, {
      status: 'SUCCESS',
      syncedThrough: '2026-12-12T10:00:00.000Z',
    });
    expect(row.syncedThrough).toEqual(new Date('2026-12-12T10:00:00Z'));

    const future = new Date(Date.now() + 86_400_000).toISOString();
    await svc.report(agent, { status: 'SUCCESS', syncedThrough: future });
    expect((row.syncedThrough as Date).getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
  });

  it('sets the first watermark when there is none', async () => {
    const { svc, row } = makeAgentStore({ id: 'a1', syncedThrough: null });
    await svc.report(row as never, {
      status: 'SUCCESS',
      syncedThrough: '2026-12-12T10:00:00.000Z',
    });
    expect(row.syncedThrough).toEqual(new Date('2026-12-12T10:00:00Z'));
  });
});

describe('BiometricSyncService.activate', () => {
  const code = '7KQ2-M9XD-P4HT';
  const stored = () => ({
    id: 'a1',
    organizationId: ORG,
    keyPrefix: 'old',
    keyHash: 'old-hash',
    activationCodeHash: sha256Hex(normalizeActivationCode(code)),
    activationExpiresAt: new Date(Date.now() + 3_600_000),
    activationCreatedById: 'admin-1',
  });

  it('trades a valid code for a new key once; the code then stops working', async () => {
    const { svc, row, audit } = makeAgentStore(stored());
    const { agentKey, organizationName } = await svc.activate({
      code: '7kq2 m9xd p4ht',
      machineName: 'COSEC-SRV',
    });
    expect(organizationName).toBe('Acme Pvt Ltd');
    const [prefix, secret] = agentKey.split('.');
    expect(row.keyPrefix).toBe(prefix);
    expect(row.keyHash).toBe(sha256Hex(secret));
    expect(row.activationCodeHash).toBeNull();
    expect(row.lastRunMachine).toBe('COSEC-SRV');
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'admin-1',
        action: 'BIOMETRIC_AGENT_ACTIVATED',
      }),
    );
    await expect(svc.activate({ code })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('refuses an expired or wrong code and keeps the old key', async () => {
    const { svc, row } = makeAgentStore({
      ...stored(),
      activationExpiresAt: new Date(Date.now() - 1000),
    });
    await expect(svc.activate({ code })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      svc.activate({ code: 'AAAA-BBBB-CCCC' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(row.keyHash).toBe('old-hash');
  });
});

describe('activation codes', () => {
  it('are XXXX-XXXX-XXXX in Crockford base32 and normalise typing mistakes', () => {
    expect(newActivationCode()).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
    );
    expect(normalizeActivationCode(' 7kq2-m9xd-p4ht ')).toBe('7KQ2M9XDP4HT');
    expect(normalizeActivationCode('O1IL')).toBe('0111');
  });
});

describe('ipAllowed', () => {
  it('matches exact IPs, including IPv4-mapped IPv6', () => {
    expect(ipAllowed('203.0.113.10', ['203.0.113.10'])).toBe(true);
    expect(ipAllowed('::ffff:203.0.113.10', ['203.0.113.10'])).toBe(true);
    expect(ipAllowed('203.0.113.11', ['203.0.113.10'])).toBe(false);
    expect(ipAllowed(undefined, ['203.0.113.10'])).toBe(false);
  });
});

describe('Control Panel support', () => {
  it('stores what the agent discovered on the PC', async () => {
    const { svc, row } = makeAgentStore({ id: 'a1' });
    await svc.recordDiscovery(row as never, {
      view: 'dbo.Mx_VEW_UserAttendanceEvents',
      columns: [{ name: 'UserID', type: 'nvarchar' }],
      sample: [['EMP0001']],
    });
    expect(row.discoveredSource).toEqual({
      view: 'dbo.Mx_VEW_UserAttendanceEvents',
      columns: [{ name: 'UserID', type: 'nvarchar' }],
      sample: [['EMP0001']],
    });
    expect(row.discoveredAt).toBeInstanceOf(Date);
  });

  it('writes no org audit row for a Super Admin (null actor)', async () => {
    const audit = { log: jest.fn() };
    const prisma = {
      biometricAgent: {
        findUnique: jest.fn().mockResolvedValue({ id: 'a1' }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const svc = new BiometricSyncService(
      {} as never,
      prisma as never,
      {} as never,
      audit as never,
    );
    const res = await svc.createActivationCode(ORG, null);
    expect(res.activationCode).toMatch(/^.{4}-.{4}-.{4}$/);
    expect(audit.log).not.toHaveBeenCalled();
    await svc.createActivationCode(ORG, 'admin-1');
    expect(audit.log).toHaveBeenCalledTimes(1);
  });

  it('searches employees within the organization only', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const svc = new BiometricSyncService(
      { user: { findMany } } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await svc.searchEmployees(ORG, ' emp1 ');
    const where = findMany.mock.calls[0][0].where;
    expect(where.organizationId).toBe(ORG);
    expect(where.OR[0].employeeId.contains).toBe('emp1');
    expect(findMany.mock.calls[0][0].take).toBe(20);
  });
});
