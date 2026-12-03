// Purpose: Which months an opening balance should be suggested for, and whether PF / PT applied in each.
// Important: pure. The amounts come from the salary structure (PayrollService); a suggestion is never used by payroll
//   until someone saves it.

export interface SuggestionMonth {
  month: number;
  year: number;
  start: string;
  end: string;
  /** 1 for a whole month; the part worked for the month of joining. */
  share: number;
}

/** The months from the start of the financial year (or joining, if later) up to, not including, the `count`+1th. */
export function suggestionMonths(
  fyStartYear: number,
  fyStartMonth: number,
  count: number,
  joiningDate: string | null,
): SuggestionMonth[] {
  const out: SuggestionMonth[] = [];
  const pad = (n: number) => String(n).padStart(2, '0');
  for (let i = 0; i < count; i++) {
    const index = fyStartMonth - 1 + i;
    const month = (index % 12) + 1;
    const year = fyStartYear + (index >= 12 ? 1 : 0);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const start = `${year}-${pad(month)}-01`;
    const end = `${year}-${pad(month)}-${pad(days)}`;
    if (joiningDate && joiningDate > end) continue;
    const share =
      joiningDate && joiningDate > start
        ? (days - Number(joiningDate.slice(8, 10)) + 1) / days
        : 1;
    out.push({ month, year, start, end, share });
  }
  return out;
}

export interface ConfigPeriod {
  effectiveFrom: string;
  effectiveTo: string | null;
  isEnabled: boolean;
}

/** Whether a statutory scheme applied in a month, by its configuration revisions; with none recorded, it did. */
export function appliedIn(
  versions: ConfigPeriod[],
  month: { start: string; end: string },
): boolean {
  if (versions.length === 0) return true;
  return versions.some(
    (v) =>
      v.isEnabled &&
      v.effectiveFrom <= month.end &&
      (!v.effectiveTo || v.effectiveTo >= month.start),
  );
}
