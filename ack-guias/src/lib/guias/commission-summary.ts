import { cents } from "@/lib/guias/acct-engine";
import { commissionOf } from "@/lib/guias/acct-import";
import { awbDigits } from "@/lib/guias/acct-duplicates";
import { armadoAwbKey, type ArmadoShare } from "@/lib/guias/armado-uld";
import { chwDiffers } from "@/lib/guias/billing-rules";
import { profitFromInvoice } from "@/lib/guias/commission-profit";

/** People the commissions summary always lists, in this order. */
export const SUMMARY_PEOPLE = ["Victor", "Pamela", "Andres", "Justy"] as const;

export type SummaryMode = "dates" | "invoices";

export type CommissionSummaryFilters = {
  mode: SummaryMode;
  from: string;
  to: string;
  invoiceFrom: string;
  invoiceTo: string;
};

export type SummarySplit = { id: string; payee: string; pct: number; paid: boolean; house: boolean };

export type SummarySource = {
  shipmentId: string;
  guiaId: string | null;
  date: string;
  clientPaidDate: string | null;
  awb: string;
  client: string;
  invoiceNo: string;
  chw: number;
  invoiced: number;
  airline: string;
  bup: boolean;
  uldText: string | null;
  pickupNeeded: boolean;
  transferNeeded: boolean;
  kopeInCost: boolean;
  kopeHandling: number;
  insuranceCost: number;
  otherCost: number;
  airlineInvoiceTotal: number | null;
  airCostManual: number | null;
  tripPickupCost: number | null;
  pickupCostManual: number | null;
  tripTransferCost: number | null;
  transferCostManual: number | null;
  handlingCostManual: number | null;
  airlineClaimOpen: boolean;
  qboChargeableWeight: number | null;
  qboDocNumber: string | null;
  invoiceAmount: number | null;
  qbInvoiceTotal: number | null;
  bupCostManual: number | null;
  clientPaid: boolean;
  splits: SummarySplit[];
};

export type SummaryFlag = "costo faltante" | "profit negativo" | "reclamo abierto" | "diferencia QuickBooks";

export type SummaryDetailRow = {
  shipmentId: string;
  date: string;
  paidDate: string;
  awb: string;
  client: string;
  invoiceNo: string;
  chw: number;
  invoiced: number;
  airlineCost: number | null;
  pickupCost: number | null;
  transferCost: number | null;
  bupCost: number | null;
  kope: number;
  insurance: number;
  other: number;
  costTotal: number;
  profit: number | null;
  ack: number | null;
  victor: number | null;
  pamela: number | null;
  andres: number | null;
  justy: number | null;
  flags: SummaryFlag[];
  pendingCost: boolean;
  missingCosts: string[];
  splitIds: string[];
};

export type PaymentSummaryRow = {
  date: string;
  client: string;
  amount: number;
  invoices: string;
  reference: string;
  derived: boolean;
  billed: number;
  costs: number;
  profit: number;
  victor: number;
  pamela: number;
  ack: number;
};

export type SellerSummaryRow = {
  name: string;
  awbs: number;
  profit: number;
  pctLabel: string;
  commission: number;
};

export type CommissionSummary = {
  filters: CommissionSummaryFilters;
  periodLabel: string;
  rows: SummaryDetailRow[];
  payments: PaymentSummaryRow[];
  sellers: SellerSummaryRow[];
  flagged: SummaryDetailRow[];
  cards: {
    awbs: number;
    invoiced: number;
    costTotal: number;
    profit: number;
    victor: number;
    pamela: number;
    ack: number;
    pendingCosts: number;
  };
};

export type ClientPaymentInput = {
  paidOn: string;
  client: string;
  amount: number;
  invoices: string;
  reference: string | null;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function one(params: Record<string, string | undefined>, key: string): string {
  return (params[key] ?? "").trim();
}

function day(value: string): string {
  return DAY.test(value) ? value : "";
}

/** The first and the last day of the month of `today`, as the default range. */
export function monthBounds(today: string): { from: string; to: string } {
  const from = `${today.slice(0, 7)}-01`;
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from, to: `${today.slice(0, 7)}-${String(last).padStart(2, "0")}` };
}

export function commissionSummaryFiltersFrom(params: Record<string, string | undefined>, today: string): CommissionSummaryFilters {
  const bounds = monthBounds(today);
  const mode: SummaryMode = one(params, "mode") === "invoices" ? "invoices" : "dates";
  const from = day(one(params, "from")) || bounds.from;
  const to = day(one(params, "to")) || bounds.to;
  return {
    mode,
    from: from <= to ? from : to,
    to: from <= to ? to : from,
    invoiceFrom: one(params, "invoiceFrom"),
    invoiceTo: one(params, "invoiceTo") || one(params, "invoiceFrom"),
  };
}

export function commissionSummaryQuery(filters: CommissionSummaryFilters, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    mode: filters.mode,
    from: filters.from,
    to: filters.to,
    ...(filters.invoiceFrom ? { invoiceFrom: filters.invoiceFrom } : {}),
    ...(filters.invoiceTo ? { invoiceTo: filters.invoiceTo } : {}),
    ...extra,
  });
  return query.toString();
}

export function periodLabel(filters: CommissionSummaryFilters): string {
  if (filters.mode === "invoices") {
    const from = filters.invoiceFrom || "—";
    const to = filters.invoiceTo || from;
    return from === to ? `factura ${from}` : `facturas ${from} al ${to}`;
  }
  return `${filters.from} al ${filters.to}`;
}

function invoiceNumber(value: string): number | null {
  const digits = value.replace(/[^\d]/g, "");
  if (!digits) return null;
  const number = Number(digits);
  return Number.isFinite(number) ? number : null;
}

function inInvoiceRange(invoiceNo: string, from: string, to: string): boolean {
  if (!from && !to) return false;
  const value = invoiceNumber(invoiceNo);
  const start = invoiceNumber(from);
  const end = invoiceNumber(to || from);
  if (value == null || start == null || end == null) {
    const key = invoiceNo.trim().toUpperCase();
    const a = from.trim().toUpperCase();
    const b = (to || from).trim().toUpperCase();
    return key >= (a <= b ? a : b) && key <= (a <= b ? b : a);
  }
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  return value >= low && value <= high;
}

/** The day the summary uses: the day the client paid, or the shipment day when that date was not kept. */
export function summaryDay(row: Pick<SummarySource, "date" | "clientPaidDate">): string {
  return row.clientPaidDate || row.date;
}

/** Client paid, and at least one person still has a commission to collect. */
export function isPendingCommission(row: SummarySource): boolean {
  return row.clientPaid && row.splits.some((split) => !split.house && !split.paid);
}

export function filterSummarySources(rows: SummarySource[], filters: CommissionSummaryFilters): SummarySource[] {
  return rows.filter((row) => {
    if (!isPendingCommission(row)) return false;
    if (filters.mode === "invoices") return inInvoiceRange(row.invoiceNo, filters.invoiceFrom, filters.invoiceTo);
    const when = summaryDay(row);
    return when >= filters.from && when <= filters.to;
  });
}

function realOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? cents(value) : null;
}

function shareOf(splits: SummarySplit[], payee: string, profit: number): number {
  const split = splits.find((item) => item.payee.toLowerCase() === payee.toLowerCase());
  return split ? commissionOf(profit, split.pct) : 0;
}

function houseShare(splits: SummarySplit[], profit: number): number {
  const houses = splits.filter((split) => split.house);
  if (houses.length === 0) return 0;
  return cents(houses.reduce((sum, split) => sum + commissionOf(profit, split.pct), 0));
}

/**
 * One guía of the summary. A missing real cost stays empty and is flagged: the fixed cost of the configuration is not used.
 * Kope is $0.10 per chargeable kilo when the client's Kope handling is 10, which is the usual rate.
 */
export function detailFromSource(source: SummarySource, armado: ArmadoShare | undefined): SummaryDetailRow {
  const airlineCost = realOrNull(source.airlineInvoiceTotal) ?? realOrNull(source.airCostManual);
  const pickupCost = source.pickupNeeded ? (realOrNull(source.tripPickupCost) ?? realOrNull(source.pickupCostManual)) : 0;
  const transferCost = source.transferNeeded ? (realOrNull(source.tripTransferCost) ?? realOrNull(source.transferCostManual)) : 0;
  const needsBup = source.bup || Boolean(source.uldText && source.uldText !== "Loose");
  const bupCost = armado ? cents(armado.cost) : needsBup ? (realOrNull(source.bupCostManual) ?? realOrNull(source.handlingCostManual)) : 0;
  const insurance = cents(source.insuranceCost);
  const other = cents(source.otherCost);
  const invoiced = cents(source.qbInvoiceTotal ?? source.invoiceAmount ?? source.invoiced);
  const settled = profitFromInvoice(invoiced, {
    chw: source.chw,
    airline: airlineCost,
    pickupNeeded: source.pickupNeeded,
    pickup: pickupCost,
    transferNeeded: source.transferNeeded,
    transfer: transferCost,
    bupNeeded: needsBup,
    bup: bupCost,
    insurance,
    other,
    kopeInCost: source.kopeInCost,
  });
  const kope = settled.kope;
  const missing = settled.pending;
  const costTotal = settled.costTotal ?? 0;
  const profit = settled.profit;
  const flags: SummaryFlag[] = [];
  if (missing) flags.push("costo faltante");
  if (profit != null && profit < 0) flags.push("profit negativo");
  if (source.airlineClaimOpen) flags.push("reclamo abierto");
  const qbWeight = source.qboChargeableWeight;
  const qbAmount = source.invoiceAmount;
  const weightDiff = qbWeight != null && chwDiffers(source.chw, qbWeight);
  const amountDiff = qbAmount != null && Math.abs(cents(qbAmount) - invoiced) >= 0.01;
  const docDiff = Boolean(source.qboDocNumber && source.invoiceNo && source.qboDocNumber.trim() !== source.invoiceNo.trim() && !source.invoiceNo.includes(source.qboDocNumber));
  if (weightDiff || amountDiff || docDiff) flags.push("diferencia QuickBooks");
  return {
    shipmentId: source.shipmentId,
    date: source.date,
    paidDate: summaryDay(source),
    awb: source.awb,
    client: source.client,
    invoiceNo: source.qboDocNumber || source.invoiceNo,
    chw: source.chw,
    invoiced,
    airlineCost,
    pickupCost,
    transferCost,
    bupCost,
    kope,
    insurance,
    other,
    costTotal,
    profit,
    ack: profit == null ? null : houseShare(source.splits, profit),
    victor: profit == null ? null : shareOf(source.splits, "Victor", profit),
    pamela: profit == null ? null : shareOf(source.splits, "Pamela", profit),
    andres: profit == null ? null : shareOf(source.splits, "Andres", profit),
    justy: profit == null ? null : shareOf(source.splits, "Justy", profit),
    flags,
    pendingCost: missing,
    missingCosts: settled.missing,
    splitIds: missing ? [] : source.splits.filter((split) => !split.house && !split.paid).map((split) => split.id),
  };
}

function invoiceList(value: string): string[] {
  return value.split(/[,;\s]+/).map((item) => item.trim()).filter(Boolean);
}

function paymentCovers(payment: ClientPaymentInput, row: SummaryDetailRow): boolean {
  const invoices = invoiceList(payment.invoices).map((item) => item.toUpperCase());
  if (row.invoiceNo && invoices.includes(row.invoiceNo.trim().toUpperCase())) return true;
  return false;
}

/** One row per client payment. Guías with no recorded payment are grouped by the day the client paid. */
export function paymentRows(rows: SummaryDetailRow[], payments: ClientPaymentInput[]): PaymentSummaryRow[] {
  const used = new Set<string>();
  const result: PaymentSummaryRow[] = [];
  for (const payment of payments) {
    const covered = rows.filter((row) => paymentCovers(payment, row));
    if (covered.length === 0) continue;
    for (const row of covered) used.add(row.shipmentId);
    result.push(sumPayment(payment.paidOn, payment.client, payment.amount, payment.invoices, payment.reference ?? "", false, covered));
  }
  const rest = new Map<string, SummaryDetailRow[]>();
  for (const row of rows) {
    if (used.has(row.shipmentId)) continue;
    const key = `${row.paidDate}|${row.client}`;
    rest.set(key, [...(rest.get(key) ?? []), row]);
  }
  for (const group of rest.values()) {
    const first = group[0];
    const invoices = [...new Set(group.map((row) => row.invoiceNo).filter(Boolean))].join(", ");
    const amount = cents(group.reduce((sum, row) => sum + row.invoiced, 0));
    result.push(sumPayment(first.paidDate, first.client, amount, invoices, "", true, group));
  }
  return result.sort((a, b) => a.date.localeCompare(b.date) || a.client.localeCompare(b.client));
}

function sumPayment(date: string, client: string, amount: number, invoices: string, reference: string, derived: boolean, rows: SummaryDetailRow[]): PaymentSummaryRow {
  return {
    date,
    client,
    amount: cents(amount),
    invoices,
    reference,
    derived,
    billed: cents(rows.reduce((sum, row) => sum + row.invoiced, 0)),
    costs: cents(rows.filter((row) => !row.pendingCost).reduce((sum, row) => sum + row.costTotal, 0)),
    profit: cents(rows.filter((row) => row.profit != null).reduce((sum, row) => sum + (row.profit ?? 0), 0)),
    victor: cents(rows.filter((row) => row.victor != null).reduce((sum, row) => sum + (row.victor ?? 0), 0)),
    pamela: cents(rows.filter((row) => row.pamela != null).reduce((sum, row) => sum + (row.pamela ?? 0), 0)),
    ack: cents(rows.filter((row) => row.ack != null).reduce((sum, row) => sum + (row.ack ?? 0), 0)),
  };
}

export function sellerRows(sources: SummarySource[], details: SummaryDetailRow[]): SellerSummaryRow[] {
  const byId = new Map(details.map((row) => [row.shipmentId, row]));
  return SUMMARY_PEOPLE.map((name) => {
    let awbs = 0;
    let profit = 0;
    let commission = 0;
    const pcts = new Set<number>();
    for (const source of sources) {
      const detail = byId.get(source.shipmentId);
      const split = source.splits.find((item) => item.payee.toLowerCase() === name.toLowerCase() && !item.paid);
      if (!detail || !split || detail.pendingCost || detail.profit == null) continue;
      awbs += 1;
      profit = cents(profit + detail.profit);
      commission = cents(commission + commissionOf(detail.profit, split.pct));
      pcts.add(split.pct);
    }
    const pctLabel = pcts.size === 0 ? "—" : pcts.size === 1 ? `${[...pcts][0]}%` : "varios";
    return { name: name === "Andres" ? "Andrés" : name, awbs, profit, pctLabel, commission };
  });
}

export function buildCommissionSummary(input: {
  filters: CommissionSummaryFilters;
  sources: SummarySource[];
  armado: Map<string, ArmadoShare>;
  payments: ClientPaymentInput[];
}): CommissionSummary {
  const chosen = filterSummarySources(input.sources, input.filters);
  const rows = chosen
    .map((source) => detailFromSource(source, input.armado.get(armadoAwbKey(source.awb)) ?? input.armado.get(awbDigits(source.awb))))
    .sort((a, b) => a.date.localeCompare(b.date) || a.awb.localeCompare(b.awb));
  const ready = rows.filter((row) => !row.pendingCost && row.profit != null);
  const cards = {
    awbs: rows.length,
    invoiced: cents(ready.reduce((sum, row) => sum + row.invoiced, 0)),
    costTotal: cents(ready.reduce((sum, row) => sum + row.costTotal, 0)),
    profit: cents(ready.reduce((sum, row) => sum + (row.profit ?? 0), 0)),
    victor: cents(ready.reduce((sum, row) => sum + (row.victor ?? 0), 0)),
    pamela: cents(ready.reduce((sum, row) => sum + (row.pamela ?? 0), 0)),
    ack: cents(ready.reduce((sum, row) => sum + (row.ack ?? 0), 0)),
    pendingCosts: rows.filter((row) => row.pendingCost).length,
  };
  return {
    filters: input.filters,
    periodLabel: periodLabel(input.filters),
    rows,
    payments: paymentRows(rows, input.payments),
    sellers: sellerRows(chosen, rows),
    flagged: rows.filter((row) => row.flags.length > 0),
    cards,
  };
}

export function moneyOrPending(value: number | null): string {
  if (value == null) return "Pendiente";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}
