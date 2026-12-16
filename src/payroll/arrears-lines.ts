// Purpose: arrears of an earlier month paid in a later one - what is paid, and the PF / ESI it brings with it.
// Responsibilities: pure functions (no database).
//
// PF and ESI are the difference between the original month priced again (by the payroll engine, with that month's own
// rates and wage ceiling) and what was already charged for it. A month already at the PF ceiling adds no PF. ESI is due
// on the arrear wages when the person was covered in that month; arrears never change coverage retroactively.

export type ArrearType = 'LOP' | 'REVISION' | 'MANUAL';

export interface ArrearEntry {
  type: ArrearType;
  month: number;
  year: number;
  days?: number;
  amount: number;
  pf: number;
  pfEmployer: number;
  pfCharges: number;
  esi: number;
  esiEmployer: number;
  /** Income tax HR fixed for the paying month; empty = worked out and spread over the months left. */
  tds?: number | null;
}

export interface MonthFigures {
  earnings?: { code: string; amount: number; cycleKey?: string }[];
  deductions?: { code: string; amount: number }[];
  employerContributions?: { code: string; amount: number }[];
}

export const ARREAR_CODES = {
  PF: 'PF_ARREAR',
  PF_EMPLOYER: 'PF_EMPLOYER_ARREAR',
  PF_CHARGES: 'PF_CHARGES_ARREAR',
  ESI: 'ESI_ARREAR',
  ESI_EMPLOYER: 'ESI_EMPLOYER_ARREAR',
} as const;

const money = (n: number) => Math.round(n * 100) / 100;

const amountOf = (lines: { code: string; amount: number }[] | undefined, ...codes: string[]) =>
  (lines ?? []).filter((l) => codes.includes(l.code)).reduce((s, l) => s + Number(l.amount || 0), 0);

/** The month's regular pay: arrears, encashment, one-off CUSTOM_ lines added by hand and non-monthly variable pay are not part of it. */
export const recurringGross = (m: MonthFigures) =>
  money(
    (m.earnings ?? [])
      .filter((l) => l.code !== 'ARREARS' && l.code !== 'LEAVE_ENCASHMENT' && !l.code.startsWith('CUSTOM_') && !l.cycleKey)
      .reduce((s, l) => s + Number(l.amount || 0), 0),
  );

/**
 * One month's arrear: `after` less `before`. `paid` is that month's saved payroll (it says whether ESI covered the
 * person); `prior` are arrears of the same month already recorded, taken off when `before` is the paid payroll itself.
 */
export function monthArrear(opts: {
  type: ArrearType;
  month: number;
  year: number;
  days?: number;
  before: MonthFigures;
  after: MonthFigures;
  paid: MonthFigures;
  prior?: ArrearEntry[];
}): ArrearEntry {
  const { before, after, paid, prior = [] } = opts;
  const taken = (key: 'amount' | 'pf' | 'pfEmployer' | 'pfCharges' | 'esi' | 'esiEmployer') =>
    prior.reduce((s, p) => s + Number(p[key] || 0), 0);
  const delta = (side: 'deductions' | 'employerContributions', ...codes: string[]) =>
    amountOf(after[side], ...codes) - amountOf(before[side], ...codes);
  const due = (n: number) => Math.max(0, money(n));

  const amount = due(recurringGross(after) - recurringGross(before) - taken('amount'));
  const covered = amountOf(paid.deductions, 'ESI') > 0 || amountOf(paid.employerContributions, 'ESI_EMPLOYER') > 0;
  const paidGross = recurringGross(paid);
  // The share ESI took of that month's pay, applied to the arrear (also right when the revised pay is above the ceiling).
  const esiOn = (side: 'deductions' | 'employerContributions', code: string) =>
    covered && paidGross > 0 ? Math.ceil((amount * amountOf(paid[side], code)) / paidGross) : 0;

  return {
    type: opts.type,
    month: opts.month,
    year: opts.year,
    ...(opts.days !== undefined ? { days: opts.days } : {}),
    amount,
    pf: due(delta('deductions', 'PF') - taken('pf')),
    pfEmployer: due(delta('employerContributions', 'PF_EMPLOYER') - taken('pfEmployer')),
    pfCharges: due(delta('employerContributions', 'EDLI_EMPLOYER', 'EPF_ADMIN_EMPLOYER') - taken('pfCharges')),
    esi: amount > 0 ? esiOn('deductions', 'ESI') : 0,
    esiEmployer: amount > 0 ? esiOn('employerContributions', 'ESI_EMPLOYER') : 0,
  };
}

/** The payroll lines a set of arrears adds to the month it is paid in. */
export function arrearLines(entries: ArrearEntry[]) {
  const sum = (key: 'amount' | 'pf' | 'pfEmployer' | 'pfCharges' | 'esi' | 'esiEmployer') =>
    money(entries.reduce((s, e) => s + Number(e[key] || 0), 0));
  const months = [...new Set(entries.map((e) => `${e.month}/${e.year}`))].join(', ');
  const line = (code: string, name: string, amount: number) => (amount > 0 ? [{ code, name, amount }] : []);
  const fixed = [...entries].reverse().find((e) => e.tds !== undefined && e.tds !== null);
  return {
    earnings: line('ARREARS', `Arrears (${months})`, sum('amount')),
    deductions: [
      ...line(ARREAR_CODES.PF, 'PF on arrears', sum('pf')),
      ...line(ARREAR_CODES.ESI, 'ESI on arrears', sum('esi')),
    ],
    employer: [
      ...line(ARREAR_CODES.PF_EMPLOYER, 'Employer PF on arrears', sum('pfEmployer')),
      ...line(ARREAR_CODES.PF_CHARGES, 'PF admin and EDLI on arrears', sum('pfCharges')),
      ...line(ARREAR_CODES.ESI_EMPLOYER, 'Employer ESI on arrears', sum('esiEmployer')),
    ],
    tds: fixed ? Number(fixed.tds) : null,
  };
}
