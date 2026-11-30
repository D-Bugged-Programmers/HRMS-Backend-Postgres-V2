// Purpose: "today" as a YYYY-MM-DD date in an ORGANISATION's own time zone, read from the company's settings.
// Important: never derive a calendar day from `new Date().toISOString().slice(0, 10)`: that is the UTC day, which for a company in
//   Asia/Kolkata is still yesterday from 00:00 to 05:30 local time. Use this (or dateStrInOrgTz when the time zone is already at hand)
//   for every "today" that drives a date rule, a default date or a stored date-only value. A real moment in time (createdAt, a punch,
//   an audit time) stays a UTC timestamp. Date-only values read back from the database (joining date, date of birth) are stored as
//   UTC midnight and need no conversion.
import { dateStrInOrgTz } from './org-date';

export const DEFAULT_ORG_TIMEZONE = 'Asia/Kolkata';

interface OrgReader {
  organization: { findFirst(args: { where: { id: string }; select: { timezone: true } }): PromiseLike<{ timezone: string | null } | null> };
}

/** The organisation's configured IANA time zone (the product default when none is set). */
export async function orgTimezoneOf(prisma: OrgReader, organizationId: string): Promise<string> {
  const org = await prisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } });
  return org?.timezone || DEFAULT_ORG_TIMEZONE;
}

/** Today's date in the organisation's time zone, for the given instant (now by default). */
export async function orgToday(prisma: OrgReader, organizationId: string, instant: Date = new Date()): Promise<string> {
  return dateStrInOrgTz(await orgTimezoneOf(prisma, organizationId), instant);
}
