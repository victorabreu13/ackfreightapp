/** Billing rules for issuing and invoicing an AWB. Existing issued AWBs are not rewritten. */

export const AES_FEE = 35;
export const DEFAULT_AWB_FEE = 50;
export const UN_FEE = 100;
export const UNCONFIRMED_CLIENT = "por confirmar";
export const CHW_AFTER_INVOICE_ALERT = "El peso cambió después de facturar. Revisar factura.";
export const SERVICE_REVIEW_LABEL = "Servicio realizado - revisar facturación";

export const NO_CLIENT_ISSUE = "Confirm the client before issuing the AWB. A client marked Por confirmar cannot be issued.";
export const NO_BOOKED_BY_ISSUE = "Type who made the booking before issuing the AWB.";
export const NO_DG_RATE_ISSUE = "This AWB is dangerous goods. Type the confirmed DG or SPOT rate before issuing. The contract rate is not used.";
export const NO_DG_UN_ISSUE = "This AWB is dangerous goods. Type the UN number before issuing.";

export function clientIsUnconfirmed(name: string | null | undefined): boolean {
  const text = (name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return !text || text === UNCONFIRMED_CLIENT || text === "to be confirmed" || text === "tbc";
}

export function issueBlockReason(input: {
  client: string | null | undefined;
  bookedBy: string | null | undefined;
  dg: boolean;
  unNumbers: string | null | undefined;
  dgSpotRate: number | null | undefined;
  hasRate: boolean;
}): string | null {
  if (clientIsUnconfirmed(input.client)) return NO_CLIENT_ISSUE;
  if (!(input.bookedBy ?? "").trim()) return NO_BOOKED_BY_ISSUE;
  if (!input.hasRate && !input.dg) return "Add the rate before issuing the AWB. It is in the AWB form, next to the chargeable kilos.";
  if (input.dg) {
    if (!(input.unNumbers ?? "").trim()) return NO_DG_UN_ISSUE;
    if (!(typeof input.dgSpotRate === "number" && Number.isFinite(input.dgSpotRate) && input.dgSpotRate > 0)) return NO_DG_RATE_ISSUE;
  }
  return null;
}

export function aesAmount(aesItn: string | null | undefined, fee = AES_FEE): number {
  return (aesItn ?? "").trim() ? fee : 0;
}

export function awbFeeAmount(clientFee: number | null | undefined, defaultFee: number | null | undefined = DEFAULT_AWB_FEE): number {
  if (typeof clientFee === "number" && clientFee > 0) return clientFee;
  if (typeof defaultFee === "number" && defaultFee > 0) return defaultFee;
  return 0;
}

export function unFeeAmount(dg: boolean, typed: number | null | undefined, defaultFee: number | null | undefined = UN_FEE): number {
  if (!dg) return 0;
  if (typeof typed === "number" && typed > 0) return typed;
  if (typeof defaultFee === "number" && defaultFee > 0) return defaultFee;
  return 0;
}

export function isIviClient(name: string | null | undefined): boolean {
  return /\bivi\b/i.test(name ?? "");
}

export function invoiceGroupingOf(name: string | null | undefined, stored: string | null | undefined): "one" | "several" {
  if (isIviClient(name)) return "one";
  return stored === "several" ? "several" : "one";
}

export function chwDiffers(appChw: number, billedChw: number | null | undefined): boolean {
  if (billedChw == null || !Number.isFinite(billedChw)) return false;
  return Math.abs(appChw - billedChw) >= 0.05;
}

export function issuedWithoutInvoice(input: {
  status: string;
  invoiceNumber?: string | null;
  qboDocNumber?: string | null;
  shipmentInvoiceNo?: string | null;
  ackInvoiceNumber?: number | null;
}): boolean {
  if (input.status !== "issued") return false;
  return ![input.invoiceNumber, input.qboDocNumber, input.shipmentInvoiceNo, input.ackInvoiceNumber != null ? String(input.ackInvoiceNumber) : ""].some((value) => String(value ?? "").trim());
}

export function overdueUninvoiced(issuedAt: Date | null | undefined, fallback: Date | null | undefined, now = new Date()): boolean {
  const stamp = issuedAt ?? fallback;
  if (!stamp) return false;
  return now.getTime() - stamp.getTime() >= 24 * 60 * 60 * 1000;
}

export function paymentStatus(input: { status: string; invoiced: boolean; paid: boolean }): "Draft" | "Issued" | "Facturada" | "Pagada" {
  if (input.paid) return "Pagada";
  if (input.invoiced) return "Facturada";
  if (input.status === "issued") return "Issued";
  return "Draft";
}

export function pickupNeedsBillingReview(input: {
  status: string | null | undefined;
  receiptCount: number;
  wfsReceiptRef?: string | null;
  driverInvoiceRef?: string | null;
}): boolean {
  if ((input.status ?? "open") !== "cancelled" && (input.status ?? "") !== "service_review") return false;
  return input.receiptCount > 0 || Boolean((input.wfsReceiptRef ?? "").trim()) || Boolean((input.driverInvoiceRef ?? "").trim());
}

export function pickupStatusLabel(input: {
  status: string | null | undefined;
  receiptCount: number;
  wfsReceiptRef?: string | null;
  driverInvoiceRef?: string | null;
}): string {
  if (pickupNeedsBillingReview(input)) return SERVICE_REVIEW_LABEL;
  if ((input.status ?? "open") === "cancelled") return "Cancelada";
  return "Open";
}
