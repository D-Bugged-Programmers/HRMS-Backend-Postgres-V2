import { sendReport } from './report-export';

describe('sendReport preview and empty reports', () => {
  const input = { title: 'T', columns: [{ header: 'Amount', key: 'a' }], filename: 'f', format: 'xlsx' as const };
  const res = (preview: boolean) => {
    const r: any = { locals: { reportColumns: { cols: [], list: false, preview } }, setHeader: jest.fn(), send: jest.fn(), json: jest.fn() };
    r.status = jest.fn(() => r);
    return r;
  };

  it('keeps decimals and answers the preview with the rows', async () => {
    const r = res(true);
    await sendReport(r, { ...input, rows: [{ a: 1234.56 }, { a: 0.5 }] });
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ total: 2, rows: [{ a: 1234.56 }, { a: 0.5 }] }));
    expect(r.send).not.toHaveBeenCalled();
  });

  it('refuses to make an empty file', async () => {
    const r = res(false);
    await sendReport(r, { ...input, rows: [] });
    expect(r.status).toHaveBeenCalledWith(404);
    expect(r.send).not.toHaveBeenCalled();
  });
});
