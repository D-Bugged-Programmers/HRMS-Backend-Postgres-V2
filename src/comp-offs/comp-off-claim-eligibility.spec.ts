import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { CompOffService } from './comp-off.service';

// claimEligibility only reports what the claim check would say; it never changes anything and never hides earlier claims.
function build(employee: unknown, check: () => Promise<void>) {
  const svc = Object.create(CompOffService.prototype) as any;
  svc.loadEarner = async () => employee;
  svc.assertEligibleToClaim = check;
  return svc as { claimEligibility: (e: string, o: string) => Promise<{ canClaim: boolean; claimBlockedReason: string | null }> };
}

describe('comp-off claim eligibility', () => {
  it('can claim when the claim check passes', async () => {
    expect(await build({ id: 'e1' }, async () => {}).claimEligibility('e1', 'o')).toEqual({ canClaim: true, claimBlockedReason: null });
  });
  it('cannot claim, with the same reason a claim would be refused with', async () => {
    const svc = build({ id: 'e1' }, async () => { throw new BadRequestException('You are not eligible for comp-off. Please speak to HR.'); });
    expect(await svc.claimEligibility('e1', 'o')).toEqual({ canClaim: false, claimBlockedReason: 'You are not eligible for comp-off. Please speak to HR.' });
  });
  it('cannot claim when comp-off is not switched on for the company', async () => {
    const svc = build({ id: 'e1' }, async () => { throw new BadRequestException('Comp-off is not switched on for your company.'); });
    expect((await svc.claimEligibility('e1', 'o')).canClaim).toBe(false);
  });
  it('an unknown employee cannot claim', async () => {
    expect((await build(null, async () => {}).claimEligibility('x', 'o')).canClaim).toBe(false);
  });
  it('a real failure is not passed off as "not eligible"', async () => {
    const svc = build({ id: 'e1' }, async () => { throw new InternalServerErrorException('db down'); });
    await expect(svc.claimEligibility('e1', 'o')).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
