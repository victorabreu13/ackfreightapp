import { codeForPlace } from "@/lib/awb/airports";

/**
 * Booking requests to the airlines, and the status of the AWB numbers in stock.
 *
 * A request has a few lines (origin, destination, kgs, rate asked). Each line takes one free AWB number of the airline and
 * marks it booked. The request goes to the booking emails of the airline by email. This file has no database: it validates
 * what was typed, writes the email and decides which manual status changes are allowed.
 */

export type BookingLineInput = { origin: string; destination: string; pieces: string; kgs: string; rate: string; date: string };
export type BookingInput = { prefix: string; notes: string; lines: BookingLineInput[] };

export type BookingLinePlan = {
  origin: string;
  destination: string;
  pieces: number | null;
  kgs: number;
  rate: number | null;
  /** YYYY-MM-DD. */
  shipDate: string | null;
};

export type BookingPlan = { error: string } | { prefix: string; notes: string | null; lines: BookingLinePlan[] };

export const MAX_BOOKING_LINES = 20;

function number(value: string): number | null {
  const text = value.replace(/[$,\s]/g, "");
  if (text === "") return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** What was typed in the form, checked. `available` is the free numbers of the airline and `emails` where the request goes. */
export function planBooking(input: BookingInput, airline: { name: string; available: number; emails: string[] }): BookingPlan {
  const prefix = input.prefix.trim();
  if (!/^\d{3}$/.test(prefix)) return { error: "Choose the airline." };
  const rows = input.lines.filter((line) => Object.values(line).some((value) => value.trim() !== ""));
  if (rows.length === 0) return { error: "Add at least one line with the origin, the destination and the kgs." };
  if (rows.length > MAX_BOOKING_LINES) return { error: `A request can have up to ${MAX_BOOKING_LINES} lines.` };
  if (airline.emails.length === 0) return { error: `${airline.name} has no email for bookings yet. Add it in Carriers.` };
  if (rows.length > airline.available) {
    return { error: airline.available === 0 ? `There are no free AWB numbers of ${airline.name}.` : `Only ${airline.available} free AWB ${airline.available === 1 ? "number" : "numbers"} of ${airline.name}, and the request has ${rows.length} lines.` };
  }

  const lines: BookingLinePlan[] = [];
  for (const [index, row] of rows.entries()) {
    const at = `Line ${index + 1}`;
    const origin = row.origin.trim().toUpperCase();
    const destination = row.destination.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(origin)) return { error: `${at}: the origin is the 3 letters of the airport, like MIA.` };
    if (!/^[A-Z]{3}$/.test(destination)) return { error: `${at}: the destination is the 3 letters of the airport, like BOG.` };
    if (origin === destination) return { error: `${at}: the origin and the destination are the same.` };
    const kgs = number(row.kgs);
    if (kgs == null || !Number.isFinite(kgs) || kgs <= 0) return { error: `${at}: type the kgs.` };
    const pieces = number(row.pieces);
    if (pieces != null && (!Number.isInteger(pieces) || pieces < 1)) return { error: `${at}: the pieces must be a whole number.` };
    const rate = number(row.rate);
    if (rate != null && (!Number.isFinite(rate) || rate < 0)) return { error: `${at}: the rate asked must be a number.` };
    const date = row.date.trim();
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime()))) return { error: `${at}: the date is not valid.` };
    lines.push({ origin, destination, pieces, kgs: Math.round(kgs * 100) / 100, rate: rate == null ? null : Math.round(rate * 10000) / 10000, shipDate: date || null });
  }
  return { prefix, notes: input.notes.trim().slice(0, 4000) || null, lines };
}

export type BookingEmailLine = BookingLinePlan & { awb: string };

const kgText = (value: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
const rateText = (value: number | null) => (value == null ? "-" : `USD ${new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(value)}/kg`);
const dateText = (value: string | null) => {
  if (!value) return "-";
  const [year, month, day] = value.split("-");
  return `${month}/${day}/${year}`;
};
const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The email of a booking request: the subject, the text and an HTML table. */
export function bookingEmail(input: { airline: string; lines: BookingEmailLine[]; notes: string | null; requester: { name: string; email: string } }) {
  const { airline, lines, notes, requester } = input;
  const routes = [...new Set(lines.map((line) => `${line.origin}-${line.destination}`))].join(", ");
  const total = lines.reduce((sum, line) => sum + line.kgs, 0);
  const subject = `Booking request - ${airline} - ${lines.length === 1 ? lines[0].awb : `${lines.length} AWBs`} - ${routes} - ${kgText(total)} kg`;

  const text = [
    `Hello ${airline} team,`,
    "",
    lines.length === 1 ? "Please confirm this booking:" : "Please confirm these bookings:",
    "",
    ...lines.map(
      (line, index) =>
        `${index + 1}. AWB ${line.awb} | ${line.origin} - ${line.destination} | ${line.pieces ?? "-"} pcs | ${kgText(line.kgs)} kg | Rate asked: ${rateText(line.rate)} | Date: ${dateText(line.shipDate)}`,
    ),
    ...(notes ? ["", "Notes:", notes] : []),
    "",
    "Thank you,",
    requester.name,
    "ACK TEAM LLC",
    requester.email,
  ].join("\n");

  const cell = "padding:6px 10px;border:1px solid #d9d9d9;";
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">
<p>Hello ${escape(airline)} team,</p>
<p>${lines.length === 1 ? "Please confirm this booking:" : "Please confirm these bookings:"}</p>
<table style="border-collapse:collapse">
<tr style="background:#f3f3f3"><th style="${cell}">AWB</th><th style="${cell}">Origin</th><th style="${cell}">Destination</th><th style="${cell}">Pcs</th><th style="${cell}">Kg</th><th style="${cell}">Rate asked</th><th style="${cell}">Date</th></tr>
${lines
  .map(
    (line) =>
      `<tr><td style="${cell}"><b>${escape(line.awb)}</b></td><td style="${cell}">${line.origin}</td><td style="${cell}">${line.destination}</td><td style="${cell}">${line.pieces ?? "-"}</td><td style="${cell}">${kgText(line.kgs)}</td><td style="${cell}">${escape(rateText(line.rate))}</td><td style="${cell}">${dateText(line.shipDate)}</td></tr>`,
  )
  .join("\n")}
</table>
${notes ? `<p><b>Notes:</b><br>${escape(notes).replace(/\n/g, "<br>")}</p>` : ""}
<p>Thank you,<br>${escape(requester.name)}<br>ACK TEAM LLC<br>${escape(requester.email)}</p>
</div>`;
  return { subject, text, html };
}

/** The emails typed in a box, separated by commas, semicolons, spaces or lines. Returns the valid ones and what was refused. */
export function parseEmails(value: string): { emails: string[]; refused: string[] } {
  const emails: string[] = [];
  const refused: string[] = [];
  for (const part of value.split(/[\s,;]+/)) {
    const email = part.trim().toLowerCase();
    if (!email) continue;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      if (!emails.includes(email)) emails.push(email);
    } else {
      refused.push(part.trim());
    }
  }
  return { emails, refused };
}

/**
 * The route of a number in stock, like MIA-GUA: the route of the AWB that holds it, or else the one asked in the booking.
 * A number that is free has none.
 */
export function stockRoute(input: {
  status: string;
  document?: { departure: string | null; destination: string | null } | null;
  bookingLine?: { origin: string; destination: string } | null;
}): string {
  if (input.status === "available" || input.status === "void") return "";
  const place = (value: string | null | undefined) => {
    const code = codeForPlace(value ?? "");
    return /^[A-Z]{3}$/.test(code) ? code : code.slice(0, 12);
  };
  if (input.document) {
    const to = place(input.document.destination);
    // An AWB with no origin typed leaves from Miami, as its documents print.
    return to ? `${place(input.document.departure) || "MIA"}-${to}` : "";
  }
  if (input.bookingLine) return `${place(input.bookingLine.origin)}-${place(input.bookingLine.destination)}`;
  return "";
}

export type StockStatus = "available" | "booked" | "reserved" | "used" | "void";

export const STOCK_STATUS_LABEL: Record<string, string> = {
  available: "Available",
  booked: "Booked",
  reserved: "In a draft",
  used: "Used",
  void: "Void",
};

/** The statuses a person can set by hand. "In a draft" is set by the system when an AWB takes the number. */
export const MANUAL_STATUSES = ["available", "booked", "used", "void"] as const;

/**
 * The status of the line of a booking comes from its stock number: booked, used (taken by an AWB), void, or released when
 * the number went back to stock or the line has none.
 */
export function bookingLineStatus(stockStatus: string | null | undefined): "booked" | "used" | "void" | "released" {
  if (stockStatus === "booked") return "booked";
  if (stockStatus === "used" || stockStatus === "reserved") return "used";
  if (stockStatus === "void") return "void";
  return "released";
}

export type BulkStatusChange =
  | { error: string }
  | { status: (typeof MANUAL_STATUSES)[number]; ids: string[]; unlinkBooking: boolean; skippedAttached: number; skippedSame: number };

/** The same status for several numbers at once. The ones an AWB holds, and the ones that already have it, are left out. */
export function planBulkStatus(rows: Array<{ id: string; status: string; documentId: string | null }>, target: string): BulkStatusChange {
  const status = MANUAL_STATUSES.find((item) => item === target);
  if (!status) return { error: "Choose Available, Booked, Used or Void." };
  if (rows.length === 0) return { error: "Tick at least one number." };
  const attached = rows.filter((row) => row.documentId);
  const same = rows.filter((row) => !row.documentId && row.status === status);
  const ids = rows.filter((row) => !row.documentId && row.status !== status).map((row) => row.id);
  if (ids.length === 0) {
    return { error: attached.length === rows.length ? "Those numbers belong to AWBs. Change them from the AWB." : `The numbers ticked are already ${STOCK_STATUS_LABEL[status].toLowerCase()}.` };
  }
  return { status, ids, unlinkBooking: status === "available", skippedAttached: attached.length, skippedSame: same.length };
}

export type StatusChange = { error: string } | { status: (typeof MANUAL_STATUSES)[number]; unlinkBooking: boolean };

/**
 * A manual change of the status of a number. A number that belongs to an AWB is changed from the AWB. Going back to available
 * takes the number out of the booking that held it.
 */
export function planStockStatus(current: { status: string; documentId: string | null }, target: string): StatusChange {
  if (current.documentId) return { error: "This number belongs to an AWB. Change it from the AWB (releasing or deleting it)." };
  const status = MANUAL_STATUSES.find((item) => item === target);
  if (!status) return { error: "Choose Available, Booked, Used or Void." };
  if (status === current.status) return { error: `The number is already ${STOCK_STATUS_LABEL[status].toLowerCase()}.` };
  return { status, unlinkBooking: status === "available" };
}
