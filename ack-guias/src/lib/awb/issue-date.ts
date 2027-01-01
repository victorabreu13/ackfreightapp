import { miamiDate } from "@/lib/awb/document";

/**
 * The date an issued AWB carries on its documents (Executed on), as the sheets print it: Dec/02/2026. A person picks it
 * in a calendar (YYYY-MM-DD). The documents that print the day they are downloaded (pickup and delivery orders, the TSA
 * letter) use the chosen date too when it is still ahead, so a set of documents can be left ready for tomorrow.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A day picked in a calendar (YYYY-MM-DD) as the sheets write it, or null when it is not a real day. */
export function issueDateText(iso: string): string | null {
  const match = iso.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  if (year < 2000 || year > 2100) return null;
  return `${MONTHS[month - 1]}/${String(day).padStart(2, "0")}/${year}`;
}

/** Dec/02/2026 as YYYY-MM-DD, for the calendar. Null when the text is not a date. */
export function issueDateIso(text: string | null | undefined): string | null {
  const match = (text ?? "").trim().match(/^([A-Za-z]{3})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const month = MONTHS.findIndex((name) => name.toLowerCase() === match[1].toLowerCase()) + 1;
  if (month === 0) return null;
  const iso = `${match[3]}-${String(month).padStart(2, "0")}-${match[2].padStart(2, "0")}`;
  return issueDateText(iso) ? iso : null;
}

/** Today in Miami, as YYYY-MM-DD. */
export function todayIso(now = new Date()): string {
  return issueDateIso(miamiDate(now)) ?? now.toISOString().slice(0, 10);
}

/**
 * The moment the documents print as their date. It is the moment of the download, unless the AWB has a date still ahead:
 * then it is that day, so documents downloaded today for tomorrow carry tomorrow. A date in the past changes nothing.
 */
export function printMoment(executedOn: string | null | undefined, now = new Date()): Date {
  const chosen = issueDateIso(executedOn);
  if (!chosen || chosen <= todayIso(now)) return now;
  // Noon UTC is the same calendar day in Miami all year.
  return new Date(`${chosen}T12:00:00Z`);
}
