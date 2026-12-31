import { AttendanceStatus as S } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import {
  att,
  defaultComponents,
  defaultSettings,
  fixed,
  makeEngine,
  makeWorld,
  percent,
  type World,
} from './testing/engine-harness';
import { applyStatutoryOverrides } from './statutory-overlay';
import {
  computeStructurePreview,
  employerMonthlyForStructure,
  employeeContributionLinesForStructure,
  employerLinesForStructure,
  monthlyFiguresForStructure,
  type StructureLineToSave,
  type StructurePreviewInput,
} from './structure-preview';

const SETTINGS_ROW = defaultSettings({
  pfEnabled: true,
  esiEnabled: true,
  gratuityEnabled: true,
  bonusEnabled: true,
});
const components = () => defaultComponents() as never;
const settings = () => applyStatutoryOverrides(SETTINGS_ROW as never, {});
const preview = (input: StructurePreviewInput) =>
  computeStructurePreview({
    input,
    components: components(),
    settings: settings(),
  });

// January 2027: a full month with no Labour Welfare Fund instalment.
const fullMonth = () =>
  Array.from({ length: 31 }, (_, i) => {
    const date = `2027-01-${String(i + 1).padStart(2, '0')}`;
    return att(
      date,
      new Date(`${date}T00:00:00Z`).getUTCDay() === 0
        ? S.WEEKLY_OFF
        : S.PRESENT,
    );
  });

// What the saved structure becomes, and what the REAL payroll engine says about it.
const overrideRows = (lines: StructureLineToSave[]) =>
  lines.map((l) => {
    if (l.valueType === 'PERCENTAGE') {
      return {
        ...percent(
          l.componentCode,
          l.percentageValue ?? 0,
          l.percentageOf ?? 'BASIC',
        ),
        isEnabled: l.isEnabled,
      };
    }
    return {
      ...fixed(l.componentCode, l.fixedAmount ?? 0),
      valueType: l.valueType,
      amountBasis: l.amountBasis ?? 'MONTHLY',
      isEnabled: l.isEnabled,
    };
  });
const engine = async (lines: StructureLineToSave[]) => {
  const w: World = makeWorld({
    settings: SETTINGS_ROW,
    overrides: overrideRows(lines),
    attendance: fullMonth(),
  });
  return makeEngine(w, '2027-02-10').calc(1, 2027);
};

describe('salary structure preview', () => {
  it('metro city: Basic is half the package, HRA 50% of Basic, Special Allowance the balance', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'METRO',
      employeeType: 'permanent',
    });
    expect(p.earnings.find((l) => l.code === 'BASIC')?.monthly).toBe(25000);
    expect(p.earnings.find((l) => l.code === 'HRA')?.monthly).toBe(12500);
    expect(p.hraPercent).toBe(50);
    expect(p.wagesPercent).toBeGreaterThanOrEqual(50);
    expect(p.grossMonthly + p.employerMonthly).toBe(p.ctcMonthly);
    expect(Math.abs(p.ctcAnnual - 600000)).toBeLessThanOrEqual(12);
    expect(p.warnings).toEqual([]);
  });

  it('other city: HRA is 40% of Basic', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'NON_METRO',
    });
    expect(p.earnings.find((l) => l.code === 'HRA')?.monthly).toBe(10000);
    expect(p.hraPercent).toBe(40);
  });

  it('village: no HRA by default, and the saved structure switches it off', () => {
    const p = preview({ mode: 'CTC', annualCtc: 600000, cityClass: 'RURAL' });
    expect(p.earnings.find((l) => l.code === 'HRA')).toBeUndefined();
    expect(p.lines.find((l) => l.componentCode === 'HRA')).toMatchObject({
      isEnabled: false,
    });
    const withHra = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'RURAL',
      hra: { enabled: true, percent: 30 },
    });
    expect(withHra.earnings.find((l) => l.code === 'HRA')?.monthly).toBe(
      Math.round(
        0.3 * (withHra.earnings.find((l) => l.code === 'BASIC')?.monthly ?? 0),
      ),
    );
  });

  it('an intern gets no PF, ESI, gratuity or bonus accrual, so the package is all pay', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 240000,
      cityClass: 'NON_METRO',
      employeeType: 'intern',
    });
    expect(p.employer).toEqual([]);
    expect(p.statutory).toMatchObject({
      pf: false,
      esi: false,
      gratuity: false,
      bonus: false,
    });
    expect(p.grossMonthly).toBe(20000);
    const off = p.lines.filter((l) => !l.isEnabled).map((l) => l.componentCode);
    expect(off).toEqual(
      expect.arrayContaining([
        'PF',
        'PF_EMPLOYER',
        'ESI',
        'ESI_EMPLOYER',
        'GRATUITY_ACCRUAL',
        'BONUS_ACCRUAL',
      ]),
    );
  });

  it('a ticked scheme can be turned off for an employee category that has it', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'METRO',
      statutory: { gratuity: false },
    });
    expect(
      p.employer.find((l) => l.code === 'GRATUITY_ACCRUAL'),
    ).toBeUndefined();
    expect(p.employer.find((l) => l.code === 'PF_EMPLOYER')).toBeDefined();
  });

  it('a monthly gross is accepted too: the package is then gross plus what the employer pays', () => {
    const p = preview({
      mode: 'GROSS',
      monthlyGross: 40000,
      cityClass: 'NON_METRO',
    });
    expect(p.grossMonthly).toBe(40000);
    expect(p.ctcMonthly).toBe(40000 + p.employerMonthly);
    expect(p.wagesPercent).toBeGreaterThanOrEqual(49.9);
  });

  it('chosen allowances keep their amount and the balance shrinks', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'METRO',
      allowances: { CONVEYANCE: 1600, MEDICAL_ALLOWANCE: 1250 },
    });
    expect(p.earnings.find((l) => l.code === 'CONVEYANCE')?.monthly).toBe(1600);
    expect(
      p.earnings.find((l) => l.code === 'MEDICAL_ALLOWANCE')?.monthly,
    ).toBe(1250);
    const plain = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'METRO',
    });
    expect(
      (p.earnings.find((l) => l.code === 'SPECIAL_ALLOWANCE')?.monthly ?? 0) +
        2850,
    ).toBe(plain.earnings.find((l) => l.code === 'SPECIAL_ALLOWANCE')?.monthly);
  });

  it('Basic is never under half of gross, even when the package does not split into whole rupees', () => {
    for (const annualCtc of [1100000, 1234567, 999999, 2400001]) {
      const p = preview({ mode: 'CTC', annualCtc, cityClass: 'METRO' });
      const basic = p.earnings.find((l) => l.code === 'BASIC')!.monthly;
      expect(basic * 2).toBeGreaterThanOrEqual(p.grossMonthly);
    }
  });

  describe('the structure states what payroll pays, in whole rupees', () => {
    // Payroll pays each line to the rupee, so nothing fractional is saved and every column is a month x 12 (BUG-01/02/03).
    it.each([1100000, 1200000, 999999, 1234567, 2400001, 600000, 720000])(
      'CTC %s: whole-rupee lines, a yearly column of twelve months, within a few rupees of the figure entered',
      (annualCtc) => {
        const p = preview({ mode: 'CTC', annualCtc, cityClass: 'METRO' });
        for (const l of p.lines) expect(Number.isInteger(l.fixedAmount ?? 0)).toBe(true);
        for (const l of p.earnings) {
          expect(Number.isInteger(l.monthly)).toBe(true);
          expect(l.annual).toBe(l.monthly * 12);
        }
        expect(p.ctcAnnual).toBe((p.grossMonthly + p.employerMonthly) * 12);
        expect(Math.abs(p.ctcAnnual - annualCtc)).toBeLessThanOrEqual(12);
        expect(p.notes.some((n) => n.includes('than entered'))).toBe(p.ctcAnnual !== annualCtc);
      },
    );

    it('HRA is a whole-rupee amount, so a percentage line never needs rounding', () => {
      for (const annualCtc of [1100000, 1234567, 999999]) {
        const p = preview({ mode: 'CTC', annualCtc, cityClass: 'NON_METRO' });
        const basic = p.lines.find(
          (l) => l.componentCode === 'BASIC',
        )!.fixedAmount!;
        const pct = p.lines.find(
          (l) => l.componentCode === 'HRA',
        )!.percentageValue!;
        expect(((basic * pct) / 100) % 1).toBeCloseTo(0, 6);
        expect(Number.isInteger(basic)).toBe(true);
      }
    });

    it('Basic is still at least half of the pay after rounding it to suit HRA', () => {
      for (const annualCtc of [1100000, 1234567, 999999, 2400001]) {
        for (const cityClass of ['METRO', 'NON_METRO'] as const) {
          const p = preview({ mode: 'CTC', annualCtc, cityClass });
          const basic = p.lines.find(
            (l) => l.componentCode === 'BASIC',
          )!.fixedAmount!;
          expect(basic * 2).toBeGreaterThanOrEqual(p.grossMonthly);
        }
      }
    });

    it('a month is paid as the nearest rupee of the package', () => {
      const p = preview({
        mode: 'CTC',
        annualCtc: 1100000,
        cityClass: 'METRO',
      });
      // Pay plus what the employer adds on top (PF and the like) is the package for the month.
      expect(Math.round(p.grossMonthly + p.employerMonthly)).toBe(
        Math.round(1100000 / 12),
      );
    });

    it('a monthly gross that is a whole number stays whole', () => {
      const p = preview({
        mode: 'GROSS',
        monthlyGross: 55000,
        cityClass: 'METRO',
      });
      expect(p.grossMonthly).toBe(55000);
      expect(p.earnings.every((l) => Number.isInteger(l.monthly))).toBe(true);
    });
  });

  it('variable pay inside the CTC is carved out of it: fixed + variable add back to the CTC', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      variableAnnual: 60000,
      variableIncludedInCtc: true,
      cityClass: 'METRO',
    });
    expect(p.variableAnnual).toBe(60000);
    expect(p.ctcAnnual).toBe(540000);
    expect(p.totalAnnual).toBe(600000);
  });

  it('variable pay on top of the CTC leaves the fixed CTC as entered', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      variableAnnual: 60000,
      variableIncludedInCtc: false,
      cityClass: 'METRO',
    });
    expect(p.ctcAnnual).toBe(600000);
    expect(p.totalAnnual).toBe(660000);
  });

  it('refuses variable pay that is as large as the CTC it is part of', () => {
    expect(() =>
      preview({
        mode: 'CTC',
        annualCtc: 600000,
        variableAnnual: 600000,
        variableIncludedInCtc: true,
        cityClass: 'METRO',
      }),
    ).toThrow('Variable pay must be less than the annual CTC.');
  });

  it('variable pay is yearly and stays out of the monthly figures', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      variableAnnual: 60000,
      cityClass: 'METRO',
    });
    expect(p.variableAnnual).toBe(60000);
    expect(p.totalAnnual).toBe(p.ctcAnnual + 60000);
    expect(
      p.lines.find((l) => l.componentCode === 'VARIABLE_PAY'),
    ).toMatchObject({
      valueType: 'MANUAL',
      fixedAmount: 60000,
      amountBasis: 'ANNUAL',
    });
  });

  it('warns when the allowances leave nothing for the Special Allowance', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 120000,
      cityClass: 'METRO',
      allowances: { CONVEYANCE: 9000 },
    });
    expect(p.warnings.join(' ')).toMatch(/more than the package/);
  });

  it('warns when Basic is set below 50% of the package', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 600000,
      cityClass: 'METRO',
      basicPercent: 40,
    });
    expect(p.warnings.join(' ')).toMatch(/at least 50%/);
  });

  it('refuses a missing amount', () => {
    expect(() => preview({ mode: 'CTC', cityClass: 'METRO' })).toThrow(
      BadRequestException,
    );
    expect(() => preview({ mode: 'GROSS', cityClass: 'METRO' })).toThrow(
      /monthly gross/,
    );
  });

  describe('matches what payroll really pays', () => {
    const cases: [string, StructurePreviewInput][] = [
      [
        'metro permanent 6L',
        {
          mode: 'CTC',
          annualCtc: 600000,
          cityClass: 'METRO',
          employeeType: 'permanent',
        },
      ],
      [
        'non-metro 4.2L with allowances',
        {
          mode: 'CTC',
          annualCtc: 420000,
          cityClass: 'NON_METRO',
          allowances: { CONVEYANCE: 1600 },
        },
      ],
      [
        'village 3L, no HRA',
        { mode: 'CTC', annualCtc: 300000, cityClass: 'RURAL' },
      ],
      [
        'intern 2.4L',
        {
          mode: 'CTC',
          annualCtc: 240000,
          cityClass: 'NON_METRO',
          employeeType: 'intern',
        },
      ],
      [
        'low pay, ESI applies, 2.2L',
        { mode: 'CTC', annualCtc: 220000, cityClass: 'NON_METRO' },
      ],
      [
        'gross 55,000',
        { mode: 'GROSS', monthlyGross: 55000, cityClass: 'METRO' },
      ],
      ['high pay 30L', { mode: 'CTC', annualCtc: 3000000, cityClass: 'METRO' }],
    ];
    it.each(cases)('%s', async (_name, input) => {
      const p = preview(input);
      const run = await engine(p.lines);
      // What the structure says is what payroll pays.
      expect(run.grossSalary).toBe(Math.round(p.grossMonthly));
      expect(Math.abs(run.ctcMonthly - p.ctcMonthly)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(run.totalEmployerContributions - p.employerMonthly),
      ).toBeLessThanOrEqual(1);
    });
  });
});

describe('employerMonthlyForStructure (the employer share of a saved structure)', () => {
  const cases: [string, StructurePreviewInput][] = [
    ['12L metro', { mode: 'CTC', annualCtc: 1200000, cityClass: 'METRO' }],
    [
      '9L non-metro',
      { mode: 'CTC', annualCtc: 900000, cityClass: 'NON_METRO' },
    ],
    [
      'low pay, ESI applies',
      { mode: 'CTC', annualCtc: 220000, cityClass: 'NON_METRO' },
    ],
    [
      'gross 55,000',
      { mode: 'GROSS', monthlyGross: 55000, cityClass: 'METRO' },
    ],
  ];
  it.each(cases)(
    'reading back the saved lines gives what the builder said: %s',
    (_n, input) => {
      const p = preview(input);
      const readBack = employerMonthlyForStructure({
        components: components(),
        settings: settings(),
        rows: p.lines,
      });
      expect(readBack).toBe(p.employerMonthly);
    },
  );

  it('is zero for a structure with nothing switched on', () => {
    expect(
      employerMonthlyForStructure({
        components: components(),
        settings: settings(),
        rows: [],
      }),
    ).toBe(0);
  });

  it('is zero when the employee has the schemes switched off', () => {
    const p = preview({
      mode: 'CTC',
      annualCtc: 1200000,
      cityClass: 'METRO',
      statutory: {
        pf: false,
        esi: false,
        gratuity: false,
        bonus: false,
        nps: false,
      },
    });
    expect(
      employerMonthlyForStructure({
        components: components(),
        settings: settings(),
        rows: p.lines,
      }),
    ).toBe(0);
  });
});

describe('monthlyFiguresForStructure (the regular month, for tax estimates)', () => {
  it('reads back the pay and the lines the tax workings need', () => {
    const p = preview({ mode: 'CTC', annualCtc: 1200000, cityClass: 'METRO' });
    const f = monthlyFiguresForStructure({
      components: components(),
      settings: settings(),
      rows: p.lines,
    });
    // Payroll pays whole rupees, so the month is the nearest rupee of the pay the builder worked to.
    expect(f.gross).toBe(Math.round(p.grossMonthly));
    expect(f.basic).toBe(p.earnings.find((l) => l.code === 'BASIC')!.monthly);
    expect(f.hra).toBe(
      Math.round(p.earnings.find((l) => l.code === 'HRA')!.monthly),
    );
    expect(f.da).toBe(0);
  });

  it('is all zero for a structure with nothing switched on', () => {
    expect(
      monthlyFiguresForStructure({
        components: components(),
        settings: settings(),
        rows: [],
      }),
    ).toEqual({ gross: 0, basic: 0, da: 0, hra: 0, lta: 0 });
  });
});

describe('the employee and employer share of PF and ESI for a saved structure', () => {
  const lines = (input: StructurePreviewInput) => {
    const p = preview(input);
    const args = { components: components(), settings: settings(), rows: p.lines };
    return { employee: employeeContributionLinesForStructure(args), employer: employerLinesForStructure(args) };
  };
  it('gives the employee PF and the employer PF from the same wages, line by line', () => {
    const { employee, employer } = lines({ mode: 'CTC', annualCtc: 1200000, cityClass: 'METRO' });
    const pf = employee.find((l) => l.code === 'PF');
    const pfEr = employer.find((l) => l.code === 'PF_EMPLOYER');
    expect(pf?.amount).toBeGreaterThan(0);
    // 12% each side by default, so the two shares are the same amount.
    expect(pf?.amount).toBe(pfEr?.amount);
  });
  it('gives ESI on both sides for low pay (employee 0.75%, employer 3.25%) and none above the ceiling', () => {
    const low = lines({ mode: 'CTC', annualCtc: 220000, cityClass: 'NON_METRO' });
    const esi = low.employee.find((l) => l.code === 'ESI')?.amount ?? 0;
    const esiEr = low.employer.find((l) => l.code === 'ESI_EMPLOYER')?.amount ?? 0;
    expect(esi).toBeGreaterThan(0);
    expect(esiEr).toBeGreaterThan(esi);
    const high = lines({ mode: 'CTC', annualCtc: 1200000, cityClass: 'METRO' });
    expect(high.employee.find((l) => l.code === 'ESI')).toBeUndefined();
  });
  it('includes Professional Tax in the employee deductions when PT is on and the pay is in a slab', () => {
    const ptSettings = applyStatutoryOverrides(defaultSettings({ pfEnabled: true, esiEnabled: true, ptEnabled: true }) as never, {});
    const p = computeStructurePreview({ input: { mode: 'CTC', annualCtc: 1200000, cityClass: 'METRO' }, components: components(), settings: ptSettings });
    const emp = employeeContributionLinesForStructure({ components: components(), settings: ptSettings, rows: p.lines });
    expect(emp.find((l) => l.code === 'PT')?.amount).toBeGreaterThan(0);
  });
  it('Professional Tax follows the employee gender: a woman earning 22,000 in Maharashtra pays none, a man pays 200', () => {
    const base = applyStatutoryOverrides(defaultSettings({ pfEnabled: true, esiEnabled: true, ptEnabled: true }) as never, {});
    const settingsWithLadders = {
      ...base,
      ptSlabs: [{ upTo: 7500, amount: 0 }, { upTo: 10000, amount: 175 }, { upTo: null, amount: 200, februaryAmount: 300 }],
      ptWomenSlabs: [{ upTo: 25000, amount: 0 }, { upTo: null, amount: 200, februaryAmount: 300 }],
      ptStateRates: [],
    } as never;
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 11000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 5500, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'SPECIAL_ALLOWANCE', valueType: 'FIXED', fixedAmount: 5500, amountBasis: 'MONTHLY', isEnabled: true },
    ] as never;
    const ptFor = (gender: string | null) =>
      employeeContributionLinesForStructure({ components: components(), settings: settingsWithLadders, rows, profile: { state: 'Maharashtra', gender } }).find((l) => l.code === 'PT')?.amount ?? 0;
    expect(ptFor('MALE')).toBe(200);
    expect(ptFor('FEMALE')).toBe(0);
    // No gender on the profile: the general ladder applies.
    expect(ptFor(null)).toBe(200);
  });
  it('PF follows an allowance switched on as counting towards PF wages', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 14100, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 7050, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'SPECIAL_ALLOWANCE', valueType: 'FIXED', fixedAmount: 7050, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const pfOf = (flag: boolean) => {
      const comps = (components() as unknown as { code: string }[]).map((c) => (c.code === 'SPECIAL_ALLOWANCE' ? { ...c, countsTowardsPfWages: flag } : c));
      return employeeContributionLinesForStructure({ components: comps as never, settings: settings(), rows }).find((l) => l.code === 'PF')?.amount ?? 0;
    };
    const ceiling = settings().pfWageCeiling;
    expect(pfOf(false)).toBe(Math.round(Math.min(14100, ceiling) * 0.12));
    expect(pfOf(true)).toBe(Math.round(Math.min(21150, ceiling) * 0.12));
  });
  it('ignores stale fixed employer PF and ESI amounts, so the employer share follows the settings too', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 12000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'PF_EMPLOYER', valueType: 'FIXED', fixedAmount: 1000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'ESI_EMPLOYER', valueType: 'FIXED', fixedAmount: 100, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const args = { components: components(), settings: settings(), rows };
    const amount = (lines: { code: string; amount: number }[], code: string) => lines.find((l) => l.code === code)?.amount;
    const employer = employerLinesForStructure(args);
    expect(amount(employer, 'PF_EMPLOYER')).toBe(amount(employeeContributionLinesForStructure(args), 'PF'));
    expect(amount(employer, 'PF_EMPLOYER')).toBe(1440);
    // Gross is 16,800 (Basic 12,000 + the automatic 40% HRA): 3.25% for the company, 0.75% for the employee.
    expect(amount(employer, 'ESI_EMPLOYER')).toBe(546);
    expect(amount(employeeContributionLinesForStructure(args), 'ESI')).toBe(126);
  });

  it('ignores stale fixed PF and ESI amounts so both follow the settings', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 10000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 5000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'PF', valueType: 'FIXED', fixedAmount: 1800, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'ESI', valueType: 'FIXED', fixedAmount: 529, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const lines = employeeContributionLinesForStructure({ components: components(), settings: settings(), rows });
    expect(lines.find((l) => l.code === 'PF')?.amount).toBe(Math.round(Math.min(10000, settings().pfWageCeiling) * 0.12));
    // Gross 15,000 is within the ESI ceiling: 0.75% rounded up, not the saved 529.
    expect(lines.find((l) => l.code === 'ESI')?.amount).toBe(Math.ceil((15000 * 0.75) / 100));
  });
  it('an allowance marked as excluded from ESI wages is left out of the ESI wages and the ceiling check', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 14000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 6000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'SPECIAL_ALLOWANCE', valueType: 'FIXED', fixedAmount: 1500, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const esiOf = (excluded: boolean) => {
      const comps = (components() as unknown as { code: string }[]).map((c) => (c.code === 'SPECIAL_ALLOWANCE' ? { ...c, excludedFromEsiWages: excluded } : c));
      return employeeContributionLinesForStructure({ components: comps as never, settings: settings(), rows }).find((l) => l.code === 'ESI')?.amount ?? 0;
    };
    expect(esiOf(false)).toBe(0); // gross 21,500 is above the ceiling
    expect(esiOf(true)).toBe(Math.ceil((20000 * 0.75) / 100)); // 20,000 counts: 150
  });
  it('a bonus saved as a monthly line is left out of the ESI wages', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 14000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 5000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'BONUS', valueType: 'FIXED', fixedAmount: 3000, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const esi = employeeContributionLinesForStructure({ components: components(), settings: settings(), rows }).find((l) => l.code === 'ESI')?.amount ?? 0;
    expect(esi).toBe(Math.ceil((19000 * 0.75) / 100)); // 19,000 counts, the 3,000 bonus does not (gross 22,000 would be over the limit)
  });
  it('HRA is left out of the ESI wages by default', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 14000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 8000, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const comps = (components() as unknown as { code: string }[]).map((c) => (c.code === 'HRA' ? { ...c, excludedFromEsiWages: true } : c));
    const esi = employeeContributionLinesForStructure({ components: comps as never, settings: settings(), rows }).find((l) => l.code === 'ESI')?.amount ?? 0;
    expect(esi).toBe(Math.ceil((14000 * 0.75) / 100)); // gross 22,000 is over the limit, but ESI wages are 14,000
  });
  it('the 50% rule adds back what is left out of the ESI wages beyond half of the pay', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 10000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'HRA', valueType: 'FIXED', fixedAmount: 7000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'SPECIAL_ALLOWANCE', valueType: 'FIXED', fixedAmount: 6000, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const comps = (components() as unknown as { code: string }[]).map((c) => (c.code === 'HRA' || c.code === 'SPECIAL_ALLOWANCE' ? { ...c, excludedFromEsiWages: true } : c));
    const esiOf = (useRule: boolean) =>
      employeeContributionLinesForStructure({ components: comps as never, settings: { ...settings(), esiUseWagesRule: useRule }, rows }).find((l) => l.code === 'ESI')?.amount ?? 0;
    expect(esiOf(false)).toBe(Math.ceil((10000 * 0.75) / 100)); // 75: only Basic counts
    expect(esiOf(true)).toBe(Math.ceil((11500 * 0.75) / 100)); // 87: wages lifted to 50% of the 23,000 pay
  });
  it('an employer contribution switched off for the CTC is not listed or counted', () => {
    const rows = [{ componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 20000, amountBasis: 'MONTHLY', isEnabled: true }];
    const linesWith = (off: string[]) => {
      const comps = (components() as unknown as { code: string }[]).map((c) => (off.includes(c.code) ? { ...c, includeInCTC: false } : c));
      return employerLinesForStructure({ components: comps as never, settings: settings(), rows });
    };
    const all = linesWith([]);
    const some = linesWith(['EDLI_EMPLOYER', 'EPF_ADMIN_EMPLOYER']);
    expect(all.map((l) => l.code)).toEqual(expect.arrayContaining(['PF_EMPLOYER', 'EDLI_EMPLOYER', 'EPF_ADMIN_EMPLOYER']));
    expect(some.map((l) => l.code)).toContain('PF_EMPLOYER');
    expect(some.map((l) => l.code)).not.toContain('EDLI_EMPLOYER');
    expect(some.map((l) => l.code)).not.toContain('EPF_ADMIN_EMPLOYER');
    expect(all.reduce((t, l) => t + l.amount, 0)).toBeGreaterThan(some.reduce((t, l) => t + l.amount, 0));
  });
  it('NPS: the employee share follows the rate, the enrolment and the earnings counted in the NPS wages', () => {
    const rows = [
      { componentCode: 'BASIC', valueType: 'FIXED', fixedAmount: 25000, amountBasis: 'MONTHLY', isEnabled: true },
      { componentCode: 'SPECIAL_ALLOWANCE', valueType: 'FIXED', fixedAmount: 5000, amountBasis: 'MONTHLY', isEnabled: true },
    ];
    const on = { ...settings(), npsEnabled: true, npsEmployerRate: 14, npsEmployeeRate: 10 };
    const nps = (over: { countsNps?: boolean; profile?: { nps: { enrolled: boolean; employeeRate: number | null } } } = {}) => {
      const comps = (components() as unknown as { code: string }[]).map((c) => (c.code === 'SPECIAL_ALLOWANCE' ? { ...c, countsTowardsNpsWages: !!over.countsNps } : c));
      const args = { components: comps as never, settings: on, rows, profile: over.profile };
      return {
        employee: employeeContributionLinesForStructure(args).find((l) => l.code === 'NPS_EMPLOYEE')?.amount ?? 0,
        employer: employerLinesForStructure(args).find((l) => l.code === 'NPS_EMPLOYER')?.amount ?? 0,
      };
    };
    expect(nps()).toEqual({ employee: 2500, employer: 3500 }); // 10% and 14% of the Basic 25,000
    expect(nps({ countsNps: true })).toEqual({ employee: 3000, employer: 4200 }); // the allowance counts: 30,000
    expect(nps({ profile: { nps: { enrolled: true, employeeRate: 5 } } }).employee).toBe(1250); // own rate
    expect(nps({ profile: { nps: { enrolled: false, employeeRate: null } } })).toEqual({ employee: 0, employer: 0 }); // not enrolled
  });
  it('has nothing for a structure with nothing switched on', () => {
    expect(employeeContributionLinesForStructure({ components: components(), settings: settings(), rows: [] })).toEqual([]);
  });
});
