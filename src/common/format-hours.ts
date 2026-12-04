// Hours kept as a decimal (overtime) shown as "8h 30m 45sec"; zero parts are left out (2 -> "2h", 1.5 -> "1h 30m").
export function formatHours(hours: number | string | null | undefined): string {
  const total = Math.max(0, Math.round((Number(hours) || 0) * 3600));
  const parts = [[Math.floor(total / 3600), 'h'], [Math.floor((total % 3600) / 60), 'm'], [total % 60, 'sec']] as const;
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`).join(' ') || '0h';
}
