import { ModuleAccessService } from './module-access.service';
import { hideWfh } from './wfh-hidden.interceptor';

const make = (company: { enableWFH: boolean }) => {
  const prisma = {
    ccFeatureFlag: { findMany: async () => [] },
    ccFlagOverride: { findMany: async () => [] },
    ccSubscription: { findFirst: async () => null },
    organization: { findUnique: async () => company },
  };
  return new ModuleAccessService(prisma as never);
};

describe('the company Work From Home switch', () => {
  it('switching it off and on again takes effect at once', async () => {
    const company = { enableWFH: true };
    const access = make(company);
    const off = async () => (await access.disabledFor('o')).has('module.feature_wfh');
    expect(await off()).toBe(false);
    company.enableWFH = false;
    access.forget('o');
    expect(await off()).toBe(true);
    expect(await access.wfhAllowedByPlatform('o')).toBe(true); // the company can still switch it back on
    company.enableWFH = true;
    access.forget('o');
    expect(await off()).toBe(false);
  });

  it('hides WFH only in what is sent out', () => {
    const body = { data: [{ workArrangement: 'WFH', workArrangementStatus: 'APPROVED', status: 'PRESENT' }] };
    hideWfh(body);
    expect(body.data[0]).toEqual({ workArrangement: 'OFFICE', workArrangementStatus: 'NONE', status: 'PRESENT' });
  });
});
