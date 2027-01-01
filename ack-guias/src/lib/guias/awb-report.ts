import { chwDiffers, issuedWithoutInvoice, overdueUninvoiced, paymentStatus } from "@/lib/guias/billing-rules";

export type AwbReportStatus = "" | "draft" | "issued" | "facturada" | "pagada" | "uninvoiced";

export type AwbReportFilters = {
  from: string;
  to: string;
  client: string;
  route: string;
  airline: string;
  status: AwbReportStatus;
};

export type AwbReportSource = {
  id: string;
  date: string;
  awb: string;
  client: string;
  route: string;
  airline: string;
  pieces: number;
  gross: number;
  chw: number;
  agreedRate: number | null;
  invoiced: number | null;
  invoiceNo: string;
  airlineCost: number | null;
  profit: number | null;
  dg: boolean;
  aesItn: string;
  bookedBy: string;
  status: string;
  issuedAt: Date | null;
  createdAt: Date;
  invoiceNumber?: string | null;
  qboDocNumber?: string | null;
  shipmentInvoiceNo?: string | null;
  ackInvoiceNumber?: number | null;
  paid: boolean;
  qboChargeableWeight: number | null;
  chwChangedAfterInvoice: boolean;
};

export type AwbReportRow = AwbReportSource & {
  payment: "Draft" | "Issued" | "Facturada" | "Pagada";
  uninvoiced: boolean;
  overdue: boolean;
  chwMismatch: boolean;
  negativeProfit: boolean;
};

export type AwbReportTotals = {
  awbs: number;
  pieces: number;
  chw: number;
  invoiced: number;
  airlineCost: number;
  profit: number;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function one(params: Record<string, string | undefined>, key: string): string {
  return (params[key] ?? "").trim();
}

function day(value: string): string {
  return DAY.test(value) ? value : "";
}

export function awbReportFiltersFrom(params: Record<string, string | undefined>, today: string): AwbReportFilters {
  const status = one(params, "status");
  const allowed: AwbReportStatus[] = ["draft", "issued", "facturada", "pagada", "uninvoiced"];
  return {
    from: day(one(params, "from")) || today,
    to: day(one(params, "to")) || day(one(params, "from")) || today,
    client: one(params, "client"),
    route: one(params, "route").toUpperCase(),
    airline: one(params, "airline"),
    status: allowed.includes(status as AwbReportStatus) ? (status as AwbReportStatus) : "",
  };
}

export function awbReportQuery(filters: AwbReportFilters, over: Record<string, string> = {}): string {
  return new URLSearchParams({
    from: filters.from,
    to: filters.to,
    client: filters.client,
    route: filters.route,
    airline: filters.airline,
    status: filters.status,
    ...over,
  }).toString();
}

function includes(hay: string, needle: string): boolean {
  return !needle || hay.toLowerCase().includes(needle.toLowerCase());
}

export function rowFromSource(source: AwbReportSource, now = new Date()): AwbReportRow {
  const invoiced = !issuedWithoutInvoice({
    status: source.status,
    invoiceNumber: source.invoiceNumber,
    qboDocNumber: source.qboDocNumber,
    shipmentInvoiceNo: source.shipmentInvoiceNo,
    ackInvoiceNumber: source.ackInvoiceNumber,
  }) || Boolean(source.invoiceNo);
  const uninvoiced = issuedWithoutInvoice({
    status: source.status,
    invoiceNumber: source.invoiceNumber || source.invoiceNo,
    qboDocNumber: source.qboDocNumber,
    shipmentInvoiceNo: source.shipmentInvoiceNo,
    ackInvoiceNumber: source.ackInvoiceNumber,
  });
  const payment = paymentStatus({ status: source.status, invoiced: invoiced && source.status === "issued", paid: source.paid });
  return {
    ...source,
    payment,
    uninvoiced,
    overdue: uninvoiced && overdueUninvoiced(source.issuedAt, source.createdAt, now),
    chwMismatch: chwDiffers(source.chw, source.qboChargeableWeight),
    negativeProfit: source.profit != null && source.profit < 0,
  };
}

export function filterAwbReport(rows: AwbReportRow[], filters: AwbReportFilters): AwbReportRow[] {
  return rows.filter((row) => {
    if (filters.from && row.date < filters.from) return false;
    if (filters.to && row.date > filters.to) return false;
    if (!includes(row.client, filters.client)) return false;
    if (filters.route && !row.route.toUpperCase().includes(filters.route)) return false;
    if (!includes(row.airline, filters.airline)) return false;
    if (filters.status === "draft" && row.payment !== "Draft") return false;
    if (filters.status === "issued" && row.status !== "issued") return false;
    if (filters.status === "facturada" && row.payment !== "Facturada") return false;
    if (filters.status === "pagada" && row.payment !== "Pagada") return false;
    if (filters.status === "uninvoiced" && !row.uninvoiced) return false;
    return true;
  });
}

export function totalsOfReport(rows: AwbReportRow[]): AwbReportTotals {
  return rows.reduce(
    (sum, row) => ({
      awbs: sum.awbs + 1,
      pieces: sum.pieces + row.pieces,
      chw: sum.chw + row.chw,
      invoiced: sum.invoiced + (row.invoiced ?? 0),
      airlineCost: sum.airlineCost + (row.airlineCost ?? 0),
      profit: sum.profit + (row.profit ?? 0),
    }),
    { awbs: 0, pieces: 0, chw: 0, invoiced: 0, airlineCost: 0, profit: 0 },
  );
}

export const AWB_REPORT_COLUMNS = [
  "Date",
  "AWB",
  "Client",
  "Route",
  "Pieces",
  "Gross kg",
  "CHW",
  "Agreed rate",
  "Invoiced",
  "QB invoice",
  "Airline cost",
  "Profit",
  "DG",
  "AES/ITN",
  "Booked by",
  "Payment",
] as const;

export function reportCells(row: AwbReportRow): Array<string | number> {
  return [
    row.date,
    row.awb || "Draft",
    row.client,
    row.route,
    row.pieces,
    row.gross,
    row.chw,
    row.agreedRate ?? "",
    row.invoiced ?? "",
    row.invoiceNo,
    row.airlineCost ?? "",
    row.profit ?? "",
    row.dg ? "Yes" : "No",
    row.aesItn,
    row.bookedBy,
    row.payment,
  ];
}
