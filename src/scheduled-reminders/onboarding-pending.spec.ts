import { onboardingPending } from './onboarding-pending';

const doc = (docType: string, status = 'PENDING') => ({ docType, status });

describe('onboardingPending', () => {
  it('does not mention documents when HR has marked none mandatory', () => {
    expect(onboardingPending([], [], false)?.pendingItems).toBe('Complete your profile details');
  });

  it('is silent when nothing is left', () => {
    expect(onboardingPending([], [], true)).toBeNull();
    expect(onboardingPending(['PAN Card'], [doc('PAN Card', 'APPROVED')], true)).toBeNull();
    // Waiting for HR is not something the employee has to do.
    expect(onboardingPending(['PAN Card'], [doc('PAN Card')], true)).toBeNull();
  });

  it('names only the mandatory documents still owed', () => {
    expect(onboardingPending(['PAN Card', 'Aadhaar Card'], [doc('PAN Card'), doc('Passport', 'REJECTED')], false)?.pendingItems)
      .toBe('Complete your profile details; upload these required documents: Aadhaar Card');
  });

  it('asks for a rejected mandatory document again', () => {
    expect(onboardingPending(['PAN Card'], [doc('PAN Card', 'REJECTED')], true)?.message)
      .toBe('Your onboarding is not finished yet. Upload these rejected documents again: PAN Card.');
  });

  it('stops asking once a rejected document has been uploaded again', () => {
    expect(onboardingPending(['PAN Card'], [doc('PAN Card', 'REJECTED'), doc('PAN Card')], true)).toBeNull();
  });

  it('asks for a newly mandatory document even if the profile was already marked complete', () => {
    expect(onboardingPending(['Passport'], [], true)?.pendingItems).toBe('Upload these required documents: Passport');
  });
});
