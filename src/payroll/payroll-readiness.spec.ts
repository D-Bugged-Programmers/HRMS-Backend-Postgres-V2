import { buildReadiness, readinessVerdict, type ReadinessEmployee } from './payroll-readiness';

const emp = (over: Partial<ReadinessEmployee> = {}): ReadinessEmployee => ({
  id: 'e1',
  name: 'Priya Sharma',
  code: 'DP-00002',
  joiningDate: '2026-04-01',
  personalData: { bankAccountNo: '500100207919', bankIFSC: 'HDFC0001234', panNumber: 'ABCDE1234F' },
  ...over,
});

const check = (
  employees: ReadinessEmployee[],
  over: { withStructure?: string[]; exits?: [string, string][] } = {},
) =>
  buildReadiness({
    month: 9,
    year: 2026,
    employees,
    withStructure: new Set(over.withStructure ?? employees.map((e) => e.id)),
    exits: new Map(over.exits ?? []),
  });

describe('buildReadiness', () => {
  it('is empty when everyone is ready', () => {
    expect(check([emp()])).toEqual([]);
  });

  it('flags someone with no salary structure as a blocker', () => {
    const [c] = check([emp()], { withStructure: [] });
    expect(c).toMatchObject({ key: 'structure', level: 'blocker' });
    expect(c.people[0]).toMatchObject({
      name: 'Priya Sharma',
      code: 'DP-00002',
    });
  });

  it('flags missing bank details, whether the account or the IFSC is blank', () => {
    const [c] = check([
      emp({ id: 'a', personalData: { bankIFSC: 'HDFC0001234' } }),
      emp({
        id: 'b',
        personalData: { bankAccountNo: '500100207919', bankIFSC: '  ' },
      }),
      emp({ id: 'c' }),
    ]);
    expect(c.key).toBe('bank');
    expect(c.people.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('treats a person without any personal data as missing bank details', () => {
    expect(check([emp({ personalData: null })])[0].key).toBe('bank');
  });

  it('lists joiners of the month with their joining date, and not earlier joiners', () => {
    const checks = check([
      emp({ id: 'old' }),
      emp({ id: 'new', joiningDate: '2026-09-28' }),
    ]);
    const joiners = checks.find((c) => c.key === 'joiners')!;
    expect(joiners.people).toEqual([
      expect.objectContaining({ id: 'new', detail: '28 Sep' }),
    ]);
  });

  it('ignores someone who joins after the month: they are not on this payroll', () => {
    expect(
      check([emp({ joiningDate: '2026-10-05' })], { withStructure: [] }),
    ).toEqual([]);
  });

  it('lists people whose last working day falls in the month', () => {
    const exits = check([emp()], { exits: [['e1', '2026-09-20']] }).find(
      (c) => c.key === 'exits',
    )!;
    expect(exits.people[0].detail).toBe('last day 20 Sep');
  });

  it('keeps a stable order: blockers first, then warnings, then information', () => {
    const checks = check(
      [emp({ personalData: {}, joiningDate: '2026-09-02' })],
      { withStructure: [], exits: [['e1', '2026-09-29']] },
    );
    expect(checks.map((c) => c.key)).toEqual([
      'structure',
      'bank',
      'pan',
      'joiners',
      'exits',
    ]);
  });
});

describe('buildReadiness - loan perquisite', () => {
  const run = (loansUntaxed?: { employeeId: string; outstanding: number; interestRate: number }[]) =>
    buildReadiness({
      month: 9,
      year: 2026,
      employees: [emp()],
      withStructure: new Set(['e1']),
      exits: new Map(),
      loansUntaxed,
    });

  it('warns who has a loan that is not taxed as a perquisite while the SBI rate is off', () => {
    const [c] = run([{ employeeId: 'e1', outstanding: 150000, interestRate: 0 }]);
    expect(c.key).toBe('perquisite');
    expect(c.level).toBe('warning');
    expect(c.people[0].detail).toBe('loan ₹1,50,000 at 0%');
  });

  it('says nothing when no such loan is passed (the rate is set, or nobody has a loan)', () => {
    expect(run()).toEqual([]);
    expect(run([])).toEqual([]);
  });
});

describe('buildReadiness - PRAN', () => {
  const run = (npsOn: boolean, personalData: Record<string, unknown>) =>
    buildReadiness({
      month: 9,
      year: 2026,
      employees: [emp({ personalData: { bankAccountNo: '500100207919', bankIFSC: 'HDFC0001234', panNumber: 'ABCDE1234F', ...personalData } })],
      withStructure: new Set(['e1']),
      exits: new Map(),
      npsOn,
    });

  it('NPS on: an enrolled employee without a PRAN is a blocker', () => {
    const [c] = run(true, {});
    expect(c.key).toBe('pran');
    expect(c.level).toBe('blocker');
  });

  it('is not asked for when NPS is off, when the employee is not enrolled, or once the PRAN is on file', () => {
    expect(run(false, {})).toEqual([]);
    expect(run(true, { npsEnrolled: 'No' })).toEqual([]);
    expect(run(true, { pranNumber: '110012345678' })).toEqual([]);
  });
});

describe('buildReadiness - statutory', () => {
  const run = (statutoryOff: boolean, employees = [emp()]) =>
    buildReadiness({
      month: 9,
      year: 2026,
      employees,
      withStructure: new Set(employees.map((e) => e.id)),
      exits: new Map(),
      statutoryOff,
    });

  it('flags statutory not set up when everything is off', () => {
    expect(run(true)).toEqual([
      {
        key: 'statutory',
        level: 'warning',
        title: 'Statutory not set up',
        people: [],
      },
    ]);
  });

  it('says nothing when something is switched on', () => {
    expect(run(false)).toEqual([]);
  });

  it('says nothing when nobody is on payroll that month', () => {
    expect(run(true, [emp({ joiningDate: '2026-12-01' })])).toEqual([]);
  });
});

describe('buildReadiness - opening balances', () => {
  const run = (
    over: {
      month?: number;
      hasYtd?: string[];
      employees?: ReadinessEmployee[];
    } = {},
  ) =>
    buildReadiness({
      month: over.month ?? 9,
      year: 2026,
      employees: over.employees ?? [emp()],
      withStructure: new Set((over.employees ?? [emp()]).map((e) => e.id)),
      exits: new Map(),
      fyStartMonth: 4,
      hasYtd: new Set(over.hasYtd ?? []),
    });

  it('asks for opening balances when payroll starts after April and none exist', () => {
    const [c] = run();
    expect(c).toMatchObject({ key: 'opening', level: 'warning' });
    expect(c.people[0].code).toBe('DP-00002');
  });

  it('is quiet once the balance is entered or earlier runs exist', () => {
    expect(run({ hasYtd: ['e1'] })).toEqual([]);
  });

  it('is quiet in the first month of the financial year', () => {
    expect(run({ month: 4 }).map((c) => c.key)).not.toContain('opening');
  });

  it('skips someone who joined this month', () => {
    expect(
      run({ employees: [emp({ joiningDate: '2026-09-10' })] }).map(
        (c) => c.key,
      ),
    ).not.toContain('opening');
  });
});

describe('readinessVerdict', () => {
  const c = (level: 'blocker' | 'warning' | 'info', n: number) => ({ key: 'bank' as const, level, title: 't', people: Array.from({ length: n }, (_, i) => ({ id: String(i), name: 'n', code: 'c' })) });
  it('is go with nothing to fix, review with warnings, no-go with a blocker', () => {
    expect(readinessVerdict([c('info', 3)]).status).toBe('go');
    expect(readinessVerdict([c('warning', 2)])).toMatchObject({ status: 'review', warnings: 2 });
    expect(readinessVerdict([c('blocker', 1), c('warning', 2)])).toMatchObject({ status: 'no-go', blockers: 1, warnings: 2 });
  });
  it('flags a missing PAN as a warning', () => {
    const e = { id: 'e1', name: 'A', code: 'C', joiningDate: '2026-04-01', personalData: { bankAccountNo: '1', bankIFSC: 'X' } };
    const checks = buildReadiness({ month: 9, year: 2026, employees: [e], withStructure: new Set(['e1']), exits: new Map() });
    expect(checks.find((k) => k.key === 'pan')).toMatchObject({ level: 'warning' });
  });
  it('mentions the higher tax rate only when the company has it switched on', () => {
    const e = { id: 'e1', name: 'A', code: 'C', joiningDate: '2026-04-01', personalData: { bankAccountNo: '1', bankIFSC: 'X' } };
    const title = (higherTdsWithoutPan: boolean) =>
      buildReadiness({ month: 9, year: 2026, employees: [e], withStructure: new Set(['e1']), exits: new Map(), higherTdsWithoutPan }).find((k) => k.key === 'pan')?.title;
    expect(title(false)).toBe('PAN missing');
    expect(title(true)).toContain('higher rate');
  });
});
