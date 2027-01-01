import { cents } from "@/lib/guias/acct-engine";
import { awbPrinted } from "@/lib/guias/invoice-lines";

/** One sales line read from QuickBooks Sales by Customer Detail. */
export type QbSalesLine = {
  customer: string;
  date: string;
  invoiceNo: string;
  product: string;
  description: string;
  qty: number;
  rate: number;
  amount: number;
  awb: string | null;
};

export type QbInvoiceGroup = {
  invoiceNo: string;
  customer: string;
  date: string;
  awb: string | null;
  lines: QbSalesLine[];
  total: number;
};

export type QbMatchTarget = {
  guiaId: string | null;
  shipmentId: string | null;
  awb: string;
  invoiceNos: string[];
};

export type QbMatch = {
  group: QbInvoiceGroup;
  target: QbMatchTarget;
  by: "invoice" | "awb";
};

const AWB = /\b(\d{3})[-\s]?(\d{8})\b/;

function cell(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object" && value && "text" in value) return String((value as { text: unknown }).text ?? "").trim();
  if (typeof value === "object" && value && "result" in value) return cell((value as { result: unknown }).result);
  return String(value).trim();
}

function money(value: string): number | null {
  const text = value.replace(/[$,\s]/g, "").replace(/^\((.*)\)$/, "-$1");
  if (!text || text === "-") return null;
  const number = Number(text);
  return Number.isFinite(number) ? cents(number) : null;
}

function headerKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

type Columns = { date: number; type: number; num: number; product: number; memo: number; qty: number; rate: number; amount: number; customer: number };

function columnsOf(row: string[]): Columns | null {
  const keys = row.map(headerKey);
  const find = (...names: string[]) => keys.findIndex((key) => names.includes(key));
  const date = find("date", "fecha");
  const amount = find("amount", "importe", "monto");
  const num = find("num", "no", "number", "invoice", "invoice no", "invoice number", "n m", "numero");
  if (date < 0 || amount < 0) return null;
  if (num < 0 && find("memo", "memo description", "description", "product service", "product") < 0) return null;
  return {
    date,
    type: find("transaction type", "type", "txn type"),
    num,
    product: find("product service", "product", "item", "producto"),
    memo: find("memo description", "memo", "description", "descripcion"),
    qty: find("qty", "quantity", "cantidad"),
    rate: find("sales price", "rate", "price", "precio"),
    amount,
    customer: find("customer", "name", "cliente"),
  };
}

export function awbFromText(value: string): string | null {
  const match = value.match(AWB);
  if (!match) return null;
  return awbPrinted(`${match[1]}${match[2]}`);
}

function isTotal(row: string[]): boolean {
  const text = row.join(" ").toLowerCase();
  return /\btotal\b/.test(text) && !row.some((item) => /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(item) || /^\d{4}-\d{2}-\d{2}$/.test(item));
}

function isInvoiceType(value: string): boolean {
  const text = value.toLowerCase();
  return !text || text === "invoice" || text === "factura" || text === "sales receipt";
}

/** Reads the rows of a Sales by Customer Detail export, grouped or with a customer column. */
export function parseSalesByCustomerDetail(rows: unknown[][]): QbInvoiceGroup[] {
  const table = rows.map((row) => row.map(cell));
  const headerAt = table.findIndex((row) => columnsOf(row));
  if (headerAt < 0) return [];
  const columns = columnsOf(table[headerAt]);
  if (!columns) return [];
  let customer = "";
  const groups = new Map<string, QbInvoiceGroup>();
  let lastInvoice = "";
  for (const row of table.slice(headerAt + 1)) {
    if (row.every((item) => !item)) continue;
    if (isTotal(row)) continue;
    const filled = row.filter(Boolean);
    if (filled.length === 1 && columnsOf(row) == null && money(filled[0]) == null) {
      customer = filled[0];
      continue;
    }
    const date = columns.date >= 0 ? row[columns.date] ?? "" : "";
    const type = columns.type >= 0 ? row[columns.type] ?? "" : "";
    const num = (columns.num >= 0 ? row[columns.num] ?? "" : "") || lastInvoice;
    const product = columns.product >= 0 ? row[columns.product] ?? "" : "";
    const memo = columns.memo >= 0 ? row[columns.memo] ?? "" : "";
    const amount = money(columns.amount >= 0 ? row[columns.amount] ?? "" : "");
    const named = columns.customer >= 0 ? row[columns.customer] ?? "" : "";
    if (named) customer = named;
    if (!isInvoiceType(type)) continue;
    if (amount == null || !num) continue;
    if (!date && !product && !memo) continue;
    lastInvoice = num;
    const qtyRaw = columns.qty >= 0 ? money(row[columns.qty] ?? "") : null;
    const rateRaw = columns.rate >= 0 ? money(row[columns.rate] ?? "") : null;
    const qty = qtyRaw && qtyRaw !== 0 ? qtyRaw : 1;
    const rate = rateRaw ?? (qty ? cents(amount / qty) : amount);
    const awb = awbFromText(`${memo} ${product} ${row.join(" ")}`);
    const line: QbSalesLine = {
      customer,
      date,
      invoiceNo: num,
      product: product || "OTHER CHARGES",
      description: memo,
      qty,
      rate,
      amount,
      awb,
    };
    const group = groups.get(num) ?? { invoiceNo: num, customer, date, awb, lines: [], total: 0 };
    group.lines.push(line);
    group.total = cents(group.total + amount);
    if (!group.awb && awb) group.awb = awb;
    if (!group.customer && customer) group.customer = customer;
    if (!group.date && date) group.date = date;
    groups.set(num, group);
  }
  return [...groups.values()];
}

function digits(value: string): string {
  return value.replace(/\D/g, "");
}

function invoiceKey(value: string): string {
  return value.replace(/[^\dA-Za-z]/g, "").toUpperCase();
}

/** Matches each invoice to an AWB by invoice number, then by the AWB in the memo or description. */
export function matchSalesInvoices(groups: QbInvoiceGroup[], targets: QbMatchTarget[]): { matched: QbMatch[]; unmatched: QbInvoiceGroup[] } {
  const matched: QbMatch[] = [];
  const unmatched: QbInvoiceGroup[] = [];
  const used = new Set<string>();
  for (const group of groups) {
    const byInvoice = targets.find((target) => {
      const id = target.shipmentId || target.guiaId || target.awb;
      if (used.has(id)) return false;
      return target.invoiceNos.some((invoice) => invoice && invoiceKey(invoice) === invoiceKey(group.invoiceNo));
    });
    const byAwb = group.awb
      ? targets.find((target) => {
          const id = target.shipmentId || target.guiaId || target.awb;
          return !used.has(id) && digits(target.awb) === digits(group.awb ?? "");
        })
      : undefined;
    const target = byInvoice ?? byAwb;
    if (!target) {
      unmatched.push(group);
      continue;
    }
    used.add(target.shipmentId || target.guiaId || target.awb);
    matched.push({ group, target, by: byInvoice ? "invoice" : "awb" });
  }
  return { matched, unmatched };
}

/** Turns a CSV export into rows. Quoted commas stay inside the cell. */
export function rowsFromCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cellText = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cellText += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cellText += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(cellText);
      cellText = "";
    } else if (char === "\n") {
      row.push(cellText);
      rows.push(row);
      row = [];
      cellText = "";
    } else if (char !== "\r") cellText += char;
  }
  if (cellText || row.length) {
    row.push(cellText);
    rows.push(row);
  }
  return rows;
}
