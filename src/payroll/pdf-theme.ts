// Purpose: the colours a payroll PDF (payslip, salary structure) is drawn in.
// Responsibilities: use the company's own brand colour when one has been set up; otherwise the app's deep teal.
// Important: the stored defaults (blue #0646b8 and the older purple #5546e0, near-black #14161d) mean "never chosen", not a choice, so
//   they show as the app teal. A colour the company picked is used exactly as picked. Pure functions, no I/O.

export const APP_PRIMARY = '#23584e';
export const APP_SECONDARY = '#183b36';
export const APP_SOFT = '#e0f4eb';
export const APP_SOFT_BORDER = '#b9dccf';

// Values the app itself saved as defaults over time: a company showing one of these has not picked a colour.
const UNSET_PRIMARY = new Set(['#0646b8', '#5546e0']);
const UNSET_SECONDARY = new Set(['#14161d']);

const HEX = /^#[0-9a-fA-F]{6}$/;
const norm = (hex: string | null | undefined) =>
  (hex ?? '').trim().toLowerCase();
const isHex = (hex: string | null | undefined): hex is string =>
  HEX.test(norm(hex));

/** `hex` blended towards white by `amount` (0 = unchanged, 1 = white). */
export function lighten(hex: string, amount: number): string {
  const h = norm(hex).slice(1);
  const mix = (i: number) => {
    const c = parseInt(h.slice(i, i + 2), 16);
    return Math.round(c + (255 - c) * amount)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${mix(0)}${mix(2)}${mix(4)}`;
}

/** The first colour in `candidates` that was actually chosen (valid hex, not a saved default). */
function chosen(
  candidates: (string | null | undefined)[],
  unset: Set<string>,
): string | null {
  for (const c of candidates)
    if (isHex(c) && !unset.has(norm(c))) return norm(c);
  return null;
}

export interface PdfTheme {
  primary: string;
  secondary: string;
  /** Light fill for highlighted cards and bars. */
  soft: string;
  softBorder: string;
}

/**
 * `primary` / `secondary` lists run from most to least specific (the payslip template, then the organization's brand colours).
 */
export function resolvePdfTheme(
  primary: (string | null | undefined)[],
  secondary: (string | null | undefined)[] = [],
): PdfTheme {
  const p = chosen(primary, UNSET_PRIMARY);
  const s = chosen(secondary, UNSET_SECONDARY);
  return {
    primary: p ?? APP_PRIMARY,
    secondary: s ?? (p ? lighten(p, 0) : APP_SECONDARY),
    soft: p ? lighten(p, 0.88) : APP_SOFT,
    softBorder: p ? lighten(p, 0.7) : APP_SOFT_BORDER,
  };
}
