// Purpose: the one rule for which calendar day a letter is dated, used by the letter list, the letter's own text, the PDF,
//   the download's file name and the date parts of the reference number.
// Important: the saved issuedAt is never changed here; the organisation's time zone is applied only when reading the day.
//   Two kinds of value are stored in issuedAt: the real moment a letter was issued, and a day HR/Admin chose by hand, which
//   is saved as exactly 12:00:00.000 UTC (see chosenIssueDayInstant). A chosen day is the day that was typed in every zone -
//   converting it would move it to the next day from UTC+12 eastwards.
import { dateStrInOrgTz } from '../common/org-date';
import { DEFAULT_ORG_TIMEZONE } from '../common/org-today';

/** What is saved when HR/Admin pick the issue date (YYYY-MM-DD) themselves. */
export const chosenIssueDayInstant = (date: string): Date => new Date(`${date}T12:00:00.000Z`);

const isChosenDay = (d: Date) => d.toISOString().endsWith('T12:00:00.000Z');

/** The letter's issue date (YYYY-MM-DD) for an organisation in `timeZone`; a missing or unknown zone takes the product default. */
export function letterIssueDay(issuedAt: Date, timeZone: string | null | undefined): string {
  if (isChosenDay(issuedAt)) return issuedAt.toISOString().slice(0, 10);
  try {
    return dateStrInOrgTz(timeZone || DEFAULT_ORG_TIMEZONE, issuedAt);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err; // RangeError = not a time zone name
    return dateStrInOrgTz(DEFAULT_ORG_TIMEZONE, issuedAt);
  }
}

/**
 * The same day as a Date whose own year / month / day read as it wherever the server runs: the reference number's date parts
 * ({DD_MM_YYYY}, {YYYY}...) are filled from those.
 */
export function letterNumberDate(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}
