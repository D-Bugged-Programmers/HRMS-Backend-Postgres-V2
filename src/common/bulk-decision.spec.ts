import { NotFoundException } from '@nestjs/common';
import { runBulk } from './bulk-decision';

describe('runBulk', () => {
  it('decides each one in turn and reports the ones refused', async () => {
    const seen: string[] = [];
    const res = await runBulk(['a', 'gone', 'b'], async (id) => {
      if (id === 'gone') throw new NotFoundException('Not found.');
      seen.push(id);
    });
    expect(seen).toEqual(['a', 'b']);
    expect(res).toEqual({ done: 2, failed: [{ id: 'gone', reason: 'Not found.' }] });
  });
});
