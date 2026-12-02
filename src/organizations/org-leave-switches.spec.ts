import { readOrgLeaveSwitches } from './org-leave-switches';

describe('readOrgLeaveSwitches - leave encashment basis', () => {
  it('is Basic unless the company chose Gross, so companies that never set it are paid as before', () => {
    expect(readOrgLeaveSwitches(null).leaveEncashmentBasis).toBe('BASIC');
    expect(readOrgLeaveSwitches({}).leaveEncashmentBasis).toBe('BASIC');
    expect(readOrgLeaveSwitches({ leaveEncashmentBasis: 'BASIC' }).leaveEncashmentBasis).toBe('BASIC');
    expect(readOrgLeaveSwitches({ leaveEncashmentBasis: 'GROSS' }).leaveEncashmentBasis).toBe('GROSS');
  });

  it('ignores a value that is not one of the two choices', () => {
    expect(readOrgLeaveSwitches({ leaveEncashmentBasis: 'CTC' }).leaveEncashmentBasis).toBe('BASIC');
  });
});
