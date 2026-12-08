import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { FieldTrackingService } from './field-tracking.service';

jest.mock('../module-access/module-gate', () => ({ featureEnabledFor: async () => true }));

describe('live tracking set by a manager', () => {
  const people = [
    { id: 'mgr', departmentId: null, reportingManagerId: null, additionalReportingManagerIds: [] },
    { id: 'mine', departmentId: null, reportingManagerId: 'mgr', additionalReportingManagerIds: [] },
    { id: 'other', departmentId: null, reportingManagerId: null, additionalReportingManagerIds: [] },
  ];
  const updateMany = jest.fn();
  const db = {
    user: {
      findMany: jest.fn(async (args: any) =>
        args.where.id ? people.filter((p) => args.where.id.in.includes(p.id)).map((p) => ({ ...p, name: p.id, fieldTrackingEnabled: true })) : people,
      ),
      updateMany,
    },
  };
  const service = Object.assign(Object.create(FieldTrackingService.prototype), { db, audit: { log: jest.fn() } }) as FieldTrackingService;
  (service as any).timelineNote = jest.fn();
  const manager = { id: 'mgr', role: Role.MANAGER, organizationId: 'org' } as never;

  beforeEach(() => updateMany.mockClear());

  it('lets them change someone who reports to them', async () => {
    await service.setEnabled(manager, ['mine'], false);
    expect(updateMany).toHaveBeenCalled();
  });

  it.each([['other'], ['mgr']])('refuses %s', async (id) => {
    await expect(service.setEnabled(manager, [id], false)).rejects.toBeInstanceOf(ForbiddenException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('lets them change the settings but not how long points are kept', async () => {
    const saved = jest.fn();
    const svc = Object.assign(Object.create(FieldTrackingService.prototype), { db: { organization: { updateMany: saved } }, audit: { log: jest.fn() } }) as any;
    svc.assertOn = jest.fn();
    svc.getSettings = jest.fn(async () => ({ intervalSeconds: 300, minDistanceMeters: 200, retentionDays: 90, maxVisitsPerDay: 0 }));
    const input = { intervalSeconds: 600, minDistanceMeters: 200, retentionDays: 90 };
    await expect(svc.updateSettings(manager, { ...input, retentionDays: 7 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(saved).not.toHaveBeenCalled();
    await svc.updateSettings(manager, input);
    expect(saved).toHaveBeenCalledTimes(1);
  });
});
