import { deriveStatutoryContext } from './formula-context';

describe('"Gratuity wages" switch on a salary component', () => {
  const context = { BASIC: 20000, HRA: 8000, SPECIAL_ALLOWANCE: 12000, GROSS_EARNINGS: 40000 };
  const wages = (rule: boolean, codes: string[]) =>
    deriveStatutoryContext(context, { gratuityUseWagesRule: rule, esiWageCeiling: 21000 } as never, false, [], false, {}, codes)
      .GRATUITY_WAGES;

  it('is Basic + DA unless an earning is switched on', () => {
    expect(wages(false, [])).toBe(20000);
    expect(wages(false, ['SPECIAL_ALLOWANCE', 'BASIC'])).toBe(32000);
  });

  it('keeps the 50% rule as the floor', () => {
    expect(wages(true, [])).toBe(20000);
    expect(wages(true, ['SPECIAL_ALLOWANCE'])).toBe(32000);
  });
});
