// Totals of hours / days shown to people are kept to 2 decimals: adding values like 0.1 and 0.2 in floating point
// otherwise leaves 38.910000000000004. noise() removes only that float error (4 decimals) where the value feeds pay.
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
export const noise = (n: number): number => Math.round((n + Number.EPSILON) * 10000) / 10000;
