import { readProgress, trackProgress } from './bulk-progress';
import { requestContextMiddleware } from './request-context';

const inRequest = (headers: Record<string, string>, fn: () => void) =>
  requestContextMiddleware(
    { headers, ip: '', user: { id: 'u1', role: 'HR' } } as never,
    { setHeader: () => undefined } as never,
    fn,
  );

describe('bulk upload progress', () => {
  it('counts rows for the user who started the upload, and a nested step shares the total', () => {
    inRequest({ 'x-progress-id': 'upload-0001' }, () => {
      const rows = trackProgress(3);
      rows();
      const leaveRows = trackProgress(1);
      leaveRows();
    });
    expect(readProgress('u1', 'upload-0001')).toEqual({ done: 2, total: 3 });
    expect(readProgress('someone-else', 'upload-0001')).toEqual({ done: 0, total: 0 });
  });

  it('records nothing without the header', () => {
    inRequest({}, () => trackProgress(3)());
    expect(readProgress('u1', '')).toEqual({ done: 0, total: 0 });
  });
});
