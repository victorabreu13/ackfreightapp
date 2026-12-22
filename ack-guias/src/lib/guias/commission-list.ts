import { csvCell } from "@/lib/guias/acct-reports";
import { isoDay, monthRange, shortDate, usd } from "@/lib/guias/acct-format";

/** One commission row as the list, the statement and the export use it. */
export type CommissionListRow = {
  splitId: string;
  date: string;
  awb: string;
  client: string;
  airline: string;
  invoiceNo: string;
  clientPaid: boolean;
  profit: number;
  pct: number;
  commission: number;
  paid: boolean;
  paidOn: string;
};

export const COMMISSION_EXPORT_HEADERS = ["Date", "AWB", "Client", "Airline", "Inv #", "Client Paid", "Profit", "%", "Commission", "Status", "Paid On"] as const;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar day as YYYY-MM-DD, or null when the text is not a real day. */
export function parseIsoDay(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  if (!ISO_DAY.test(text)) return null;
  const date = new Date(`${text}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text ? null : text;
}

/**
 * The paid-on day chosen when commissions are marked as paid. An empty value falls back to today.
 * Null when the text is not a real YYYY-MM-DD day.
 */
export function parsePaidOn(value: string | null | undefined, today: string): string | null {
  const text = (value ?? "").trim();
  if (!text) return parseIsoDay(today);
  return parseIsoDay(text);
}

/** The months present in the commissions, newest first, as YYYY-MM. */
export function commissionMonths(dates: Array<Date | string>): string[] {
  const months = new Set<string>();
  for (const value of dates) {
    const day = typeof value === "string" ? value.slice(0, 10) : isoDay(value);
    if (day.length >= 7) months.add(day.slice(0, 7));
  }
  return [...months].sort().reverse();
}

/**
 * The shipment dates kept by the Period / Month selector and the optional From / To range.
 * The two compose: a month is narrowed further by From and To.
 */
export function commissionDateWhere(month: string, from: string, to: string): { gte?: Date; lt?: Date } | undefined {
  const range = monthRange(month);
  let gte = range?.from;
  let lt = range?.to;
  const fromDay = parseIsoDay(from);
  const toDay = parseIsoDay(to);
  if (fromDay) {
    const start = new Date(`${fromDay}T00:00:00.000Z`);
    if (!gte || start > gte) gte = start;
  }
  if (toDay) {
    const end = new Date(`${toDay}T00:00:00.000Z`);
    const next = new Date(end.getTime() + 86_400_000);
    if (!lt || next < lt) lt = next;
  }
  if (!gte && !lt) return undefined;
  return { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) };
}

/**
 * The invoice number shown on a commission: the one typed or imported on the shipment, then the
 * ACK invoice, then the number on the guía (including the QuickBooks document number).
 */
export function resolveInvoiceNo(
  shipmentInvoiceNo: string | null | undefined,
  invoiceNumber: number | string | null | undefined,
  guiaInvoiceNumber?: string | null,
  qboDocNumber?: string | null,
): string {
  for (const value of [shipmentInvoiceNo, invoiceNumber, guiaInvoiceNumber, qboDocNumber]) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

/** Live search: AWB, Inv #, client or airline, as a case-insensitive substring. */
export function commissionMatches(row: Pick<CommissionListRow, "awb" | "invoiceNo" | "client" | "airline">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.awb, row.invoiceNo, row.client, row.airline].some((value) => value.toLowerCase().includes(needle));
}

export function filterCommissionRows<T extends Pick<CommissionListRow, "awb" | "invoiceNo" | "client" | "airline">>(rows: T[], query: string): T[] {
  return rows.filter((row) => commissionMatches(row, query));
}

export function commissionTotal(rows: Array<{ commission: number }>): number {
  return rows.reduce((sum, row) => sum + row.commission, 0);
}

function statusOf(row: CommissionListRow): string {
  return row.paid ? "Paid" : "Owed";
}

function clientPaidOf(row: CommissionListRow): string {
  return row.clientPaid ? "Paid" : "Open";
}

/** A readable statement of the chosen commissions, for the clipboard. */
export function commissionStatement(person: string, rows: CommissionListRow[]): string {
  const total = commissionTotal(rows);
  const lines = [
    `ACK commissions — ${person}`,
    `${rows.length} commission${rows.length === 1 ? "" : "s"} · ${usd(total)}`,
    "",
  ];
  for (const row of rows) {
    const invoice = row.invoiceNo ? `Inv ${row.invoiceNo}` : "Inv —";
    const paidOn = row.paidOn ? ` · paid on ${row.paidOn}` : "";
    lines.push(
      `${shortDate(new Date(`${row.date}T00:00:00.000Z`))}  ${row.awb}  ${row.client}  ${invoice}  ${row.airline || "—"}  profit ${usd(row.profit)}  ${row.pct}%  ${usd(row.commission)}  ${statusOf(row)}  client ${clientPaidOf(row)}${paidOn}`,
    );
  }
  lines.push("", `Total commission: ${usd(total)}`);
  return lines.join("\n");
}

function exportCells(row: CommissionListRow): Array<string | number> {
  return [
    row.date,
    row.awb,
    row.client,
    row.airline,
    row.invoiceNo,
    clientPaidOf(row),
    row.profit,
    row.pct,
    row.commission,
    statusOf(row),
    row.paidOn,
  ];
}

/** The CSV of the chosen commissions, with the columns the Commissions export uses. */
export function commissionCsv(rows: CommissionListRow[]): string {
  return [COMMISSION_EXPORT_HEADERS, ...rows.map(exportCells)].map((line) => line.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function commissionExportRows(rows: CommissionListRow[]): Array<Array<string | number>> {
  return rows.map(exportCells);
}
