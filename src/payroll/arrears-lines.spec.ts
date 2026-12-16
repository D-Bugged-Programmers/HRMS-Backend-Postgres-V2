import { arrearLines, monthArrear, recurringGross } from './arrears-lines';

const month = (basic: number, pf: number, esi = 0) => ({
  earnings: [{ code: 'BASIC', amount: basic }],
  deductions: [{ code: 'PF', amount: pf }, { code: 'ESI', amount: esi }],
  employerContributions: [{ code: 'PF_EMPLOYER', amount: pf }],
});

describe('arrears lines', () => {
  const base = { type: 'LOP' as const, month: 10, year: 2026, days: 1 };

  it('charges PF only up to what the original month had left below its ceiling', () => {
    const capped = monthArrear({ ...base, before: month(67667, 3000), after: month(70000, 3000), paid: month(67667, 3000) });
    expect(capped.amount).toBe(2333);
    expect(capped.pf).toBe(0);
    const below = monthArrear({ ...base, before: month(14500, 1740), after: month(15000, 1800), paid: month(14500, 1740) });
    expect(below.pf).toBe(60);
  });

  it('charges ESI on the arrear only when the person was covered that month', () => {
    const covered = monthArrear({ ...base, before: month(19333, 0, 145), after: month(20000, 0, 150), paid: month(19333, 0, 145) });
    expect(covered.esi).toBe(6);
    const not = monthArrear({ ...base, before: month(29000, 0), after: month(30000, 0), paid: month(29000, 0) });
    expect(not.esi).toBe(0);
  });

  it('takes off arrears of the month already recorded', () => {
    const prior = [monthArrear({ ...base, before: month(10000, 1200), after: month(11000, 1320), paid: month(10000, 1200) })];
    const again = monthArrear({ ...base, type: 'REVISION', before: month(10000, 1200), after: month(11000, 1320), paid: month(10000, 1200), prior });
    expect(again.amount).toBe(0);
    expect(again.pf).toBe(0);
  });

  it('adds one line of each kind to the paying month and keeps a fixed TDS', () => {
    const e = monthArrear({ ...base, before: month(14500, 1740), after: month(15000, 1800), paid: month(14500, 1740) });
    const lines = arrearLines([{ ...e, tds: 25 }]);
    expect(lines.earnings).toEqual([{ code: 'ARREARS', name: 'Arrears (10/2026)', amount: 500 }]);
    expect(lines.deductions).toEqual([{ code: 'PF_ARREAR', name: 'PF on arrears', amount: 60 }]);
    expect(lines.tds).toBe(25);
    expect(arrearLines([]).earnings).toEqual([]);
  });
});

describe('recurringGross', () => {
  it('ignores one-off CUSTOM_ earnings, so they do not hide a revision difference', () => {
    const paid = {
      earnings: [
        { code: 'BASIC', amount: 40000 },
        { code: 'CUSTOM_BONUS', amount: 10000 },
      ],
    };
    expect(recurringGross(paid)).toBe(40000);
  });
});
