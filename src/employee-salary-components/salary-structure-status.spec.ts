import { assessStructure } from './salary-structure-status';

const names = { BASIC: 'Basic Salary', HRA: 'House Rent Allowance', ALW: 'Allowance' };
const row = (componentCode: string, valueType: string, extra: Record<string, unknown> = {}) => ({
  componentCode, valueType, isEnabled: true, componentRef: { name: (names as Record<string, string>)[componentCode], type: 'EARNING' }, ...extra,
});
const fixed = (code: string, amount: number, extra = {}) => row(code, 'FIXED', { fixedAmount: amount, ...extra });
const percent = (code: string, value: number, of: string | null = 'BASIC') => row(code, 'PERCENTAGE', { percentageValue: value, percentageOf: of });
const check = (saved: ReturnType<typeof row>[], defaults: ReturnType<typeof row>[] = []) => assessStructure(saved, defaults, names);

describe('assessStructure', () => {
  it('is not set up when nothing is saved, whatever defaults are filled in', () => {
    expect(check([], [percent('HRA', 0)])).toEqual({ status: 'NOT_SET_UP', issues: [], excludedComponentCodes: [] });
    expect(check([], [percent('HRA', 40)]).status).toBe('NOT_SET_UP');
  });

  it('is ready with Basic and a default HRA worked out from it', () => {
    expect(check([fixed('BASIC', 30000)], [percent('HRA', 40)])).toEqual({ status: 'READY', issues: [], excludedComponentCodes: [] });
  });

  it('keeps saved zero values: a configured structure may contain them', () => {
    expect(check([fixed('BASIC', 30000), fixed('ALW', 0)]).status).toBe('READY');
    // 0% HRA of a real Basic (a village location) is a real line.
    expect(check([fixed('BASIC', 30000)], [percent('HRA', 0)]).excludedComponentCodes).toEqual([]);
  });

  it('does not require Basic when nothing depends on it, and drops the default that would', () => {
    expect(check([fixed('ALW', 15000)], [percent('HRA', 40)])).toEqual({ status: 'READY', issues: [], excludedComponentCodes: ['HRA'] });
  });

  it('is incomplete when a saved percentage has no base in the structure, even though other pay is positive', () => {
    expect(check([fixed('ALW', 15000), percent('HRA', 40)])).toEqual({
      status: 'INCOMPLETE',
      issues: ['House Rent Allowance is a percentage of Basic Salary, which is not part of this salary structure.'],
      excludedComponentCodes: ['HRA'],
    });
    expect(check([percent('HRA', 40, null)]).issues[0]).toContain('what it is a percentage of is not set');
  });

  it('treats a Basic that is switched off as not there', () => {
    expect(check([fixed('BASIC', 30000, { isEnabled: false }), percent('HRA', 40), fixed('ALW', 100)]).status).toBe('INCOMPLETE');
  });

  it('follows a percentage of a percentage back to its base, in any order', () => {
    expect(check([percent('ALW', 10, 'HRA'), percent('HRA', 40), fixed('BASIC', 1000)]).status).toBe('READY');
    expect(check([percent('ALW', 10, 'HRA'), percent('HRA', 40), fixed('X', 5)]).excludedComponentCodes.sort()).toEqual(['ALW', 'HRA']);
  });

  it('is incomplete when no amount has been entered anywhere', () => {
    expect(check([fixed('BASIC', 0)], [percent('HRA', 40)])).toMatchObject({ status: 'INCOMPLETE', issues: ['No salary amount has been entered.'] });
    // Only a deduction saved: no pay.
    expect(check([row('PF', 'FIXED', { fixedAmount: 1800, componentRef: { type: 'DEDUCTION' } })]).status).toBe('INCOMPLETE');
  });

  it('counts yearly and one-time pay as an amount', () => {
    expect(check([row('JOINING', 'MANUAL', { amountBasis: 'ANNUAL', fixedAmount: 50000 })]).status).toBe('READY');
  });
});
