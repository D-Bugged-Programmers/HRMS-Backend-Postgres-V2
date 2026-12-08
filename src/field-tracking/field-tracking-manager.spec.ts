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
});
