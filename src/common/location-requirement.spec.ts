import { LocationRequirement } from '@prisma/client';
import { locationModeForPunch, resolveLocationMode } from './location-requirement';

describe('resolveLocationMode', () => {
  it("an employee's own setting wins over the organization's", () => {
    expect(resolveLocationMode(LocationRequirement.NOT_NEEDED, { locationMode: 'ENFORCED' })).toBe('NOT_NEEDED');
    expect(resolveLocationMode(LocationRequirement.RECORD_ONLY, { locationMode: 'NOT_NEEDED' })).toBe('RECORD_ONLY');
    expect(resolveLocationMode(LocationRequirement.ENFORCED, { locationMode: 'NOT_NEEDED' })).toBe('ENFORCED');
  });

  it('DEFAULT follows the organization, and falls back to ENFORCED when unset or unknown', () => {
    expect(resolveLocationMode(LocationRequirement.DEFAULT, { locationMode: 'RECORD_ONLY' })).toBe('RECORD_ONLY');
    expect(resolveLocationMode(LocationRequirement.DEFAULT, {})).toBe('ENFORCED');
    expect(resolveLocationMode(LocationRequirement.DEFAULT, null)).toBe('ENFORCED');
    expect(resolveLocationMode(undefined, { locationMode: 'SOMETHING_ELSE' })).toBe('ENFORCED');
  });
  it('takes the location when no selfie is taken, even under "Not needed"', () => {
    expect(locationModeForPunch('NOT_NEEDED', false)).toBe('RECORD_ONLY');
    expect(locationModeForPunch('NOT_NEEDED', true)).toBe('NOT_NEEDED');
    expect(locationModeForPunch('ENFORCED', false)).toBe('ENFORCED');
    expect(locationModeForPunch('RECORD_ONLY', false)).toBe('RECORD_ONLY');
  });
});
