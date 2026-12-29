import { managerLineChange } from './manager-change-notifications';

describe('managerLineChange', () => {
  it('names the managers taken off and the ones added', () => {
    expect(
      managerLineChange(
        { reportingManagerId: 'yash', additionalReportingManagerIds: ['reena'] },
        { reportingManagerId: 'jigar', additionalReportingManagerIds: ['reena'] },
      ),
    ).toEqual({ removed: ['yash'], added: ['jigar'] });
  });
  it('changes nothing when the line is the same', () => {
    expect(managerLineChange({ reportingManagerId: 'a' }, { reportingManagerId: 'a', additionalReportingManagerIds: [] })).toEqual({ removed: [], added: [] });
  });
  it('treats a swap between primary and additional as no change', () => {
    expect(
      managerLineChange({ reportingManagerId: 'a', additionalReportingManagerIds: ['b'] }, { reportingManagerId: 'b', additionalReportingManagerIds: ['a'] }),
    ).toEqual({ removed: [], added: [] });
  });
});
