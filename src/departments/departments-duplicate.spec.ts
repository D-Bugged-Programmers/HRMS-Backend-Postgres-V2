// A second department with a name or code already in use is refused, and the message says which of the two clashes.
import { ConflictException } from '@nestjs/common';
import { DepartmentsService } from './departments.service';

function serviceWith(existing: { name: string; code: string } | null) {
  const prisma: any = { department: { findFirst: jest.fn().mockResolvedValue(existing) } };
  return new DepartmentsService(prisma, {} as any, {} as any);
}

describe('DepartmentsService.create duplicate message', () => {
  const dto: any = { name: 'QA Testing Dept', code: '7' };

  it('names the code when only the code is taken', async () => {
    const svc = serviceWith({ name: 'Finance', code: '7' });
    await expect(svc.create(dto, 'org-1')).rejects.toThrow(/code "7" is already used by "Finance"/);
  });

  it('names the department name when only the name is taken', async () => {
    const svc = serviceWith({ name: 'QA Testing Dept', code: 'QA' });
    await expect(svc.create(dto, 'org-1')).rejects.toThrow(/named "QA Testing Dept" already exists/);
  });

  it('says both when both match', async () => {
    const svc = serviceWith({ name: 'QA Testing Dept', code: '7' });
    const err = await svc.create(dto, 'org-1').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toMatch(/"QA Testing Dept" with code "7"/);
  });
});
