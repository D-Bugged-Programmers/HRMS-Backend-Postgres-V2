import { ExecutionContext, ServiceUnavailableException } from '@nestjs/common';
import { MaintenanceGuard } from './maintenance.guard';
import {
  MAINTENANCE_CODE,
  MaintenanceService,
  parseMaintenance,
  DEFAULT_MAINTENANCE_MESSAGE,
} from './maintenance.service';

function serviceWith(rows: { key: string; value: unknown }[] | Error) {
  const prisma = {
    ccSetting: {
      findMany: jest.fn(() =>
        rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows),
      ),
    },
  };
  return { service: new MaintenanceService(prisma as never), prisma };
}

function ctx(user: { email: string } | undefined, path = '/leaves') {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user, path }) }),
  } as unknown as ExecutionContext;
}

const ON = [
  { key: 'platform.maintenance_mode', value: true },
  { key: 'platform.maintenance_message', value: 'Back at 6 PM' },
  {
    key: 'platform.maintenance_bypass_emails',
    value: 'Boss@Acme.com, qa@acme.com',
  },
];

describe('parseMaintenance', () => {
  it('reads the switch as a bool or the string "true"', () => {
    expect(
      parseMaintenance([{ key: 'platform.maintenance_mode', value: true }])
        .enabled,
    ).toBe(true);
    expect(
      parseMaintenance([{ key: 'platform.maintenance_mode', value: 'true' }])
        .enabled,
    ).toBe(true);
    expect(
      parseMaintenance([{ key: 'platform.maintenance_mode', value: false }])
        .enabled,
    ).toBe(false);
    expect(parseMaintenance([]).enabled).toBe(false);
  });

  it('falls back to the standard message and lower-cases the allowlist', () => {
    const s = parseMaintenance([
      { key: 'platform.maintenance_message', value: '  ' },
      ...ON.slice(2),
    ]);
    expect(s.message).toBe(DEFAULT_MAINTENANCE_MESSAGE);
    expect([...s.bypassEmails]).toEqual(['boss@acme.com', 'qa@acme.com']);
  });
});

describe('MaintenanceService', () => {
  it('lets everyone through when maintenance is off', async () => {
    const { service } = serviceWith([]);
    await expect(
      service.assertOpenFor('anyone@acme.com'),
    ).resolves.toBeUndefined();
  });

  it('refuses with 503 MAINTENANCE unless the account is allowlisted', async () => {
    const { service } = serviceWith(ON);
    await expect(
      service.assertOpenFor('boss@acme.com'),
    ).resolves.toBeUndefined();
    const err = await service.assertOpenFor('worker@acme.com').catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({
      code: MAINTENANCE_CODE,
      message: 'Back at 6 PM',
    });
  });

  it('fails open when the settings cannot be read, and caches the lookup', async () => {
    const { service, prisma } = serviceWith(new Error('db down'));
    await expect(
      service.assertOpenFor('worker@acme.com'),
    ).resolves.toBeUndefined();
    await service.state();
    expect(prisma.ccSetting.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('MaintenanceGuard', () => {
  it('passes requests without an HRMS user (public and Control Center routes) and /auth/*', async () => {
    const guard = new MaintenanceGuard(serviceWith(ON).service);
    await expect(guard.canActivate(ctx(undefined))).resolves.toBe(true);
    await expect(
      guard.canActivate(ctx({ email: 'worker@acme.com' }, '/auth/logout')),
    ).resolves.toBe(true);
  });

  it('refuses a signed-in user during maintenance but not an allowlisted one', async () => {
    const guard = new MaintenanceGuard(serviceWith(ON).service);
    await expect(
      guard.canActivate(ctx({ email: 'worker@acme.com' })),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(
      guard.canActivate(ctx({ email: 'boss@acme.com' })),
    ).resolves.toBe(true);
  });
});
