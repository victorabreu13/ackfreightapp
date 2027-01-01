"use server";

import ExcelJS from "exceljs";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { applyInvoiceLines } from "@/lib/guias/qb-invoice-apply";
import { matchSalesInvoices, parseSalesByCustomerDetail, rowsFromCsv, type QbInvoiceGroup } from "@/lib/guias/qb-sales-import";
import { accessForCompany } from "@/lib/guias/qbo-connection";
import { companyKeyOrNull, fetchQuickBooksInvoice } from "@/lib/guias/qbo";

function text(value: FormDataEntryValue | null): string {
  return String(value ?? "").trim();
}

async function requireFinance() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canViewFinance(user)) redirect("/guias?error=The%20accounting%20is%20only%20for%20the%20accounting");
  return user;
}

function back(message: string, kind: "notice" | "error" = "notice"): never {
  redirect(`/guias/invoices/import?${kind}=${encodeURIComponent(message)}`);
}

async function rowsFromUpload(file: File): Promise<unknown[][]> {
  const name = file.name.toLowerCase();
  const buffer = Buffer.from(await file.arrayBuffer());
  if (name.endsWith(".csv") || file.type.includes("csv")) return rowsFromCsv(buffer.toString("utf8"));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];
  const rows: unknown[][] = [];
  sheet.eachRow((row) => {
    const values = Array.isArray(row.values) ? row.values.slice(1) : [];
    rows.push(values);
  });
  return rows;
}

async function targets() {
  const shipments = await prisma.acctShipment.findMany({
    where: { guiaId: { not: null } },
    select: { id: true, guiaId: true, awb: true, invoiceNo: true },
    take: 5000,
  });
  const guias = await prisma.airWaybillDocument.findMany({
    where: { id: { in: shipments.map((row) => row.guiaId).filter((id): id is string => Boolean(id)) } },
    select: { id: true, invoiceNumber: true, qboDocNumber: true },
  });
  const guiaOf = new Map(guias.map((guia) => [guia.id, guia]));
  return shipments.map((shipment) => {
    const guia = shipment.guiaId ? guiaOf.get(shipment.guiaId) : undefined;
    return {
      guiaId: shipment.guiaId,
      shipmentId: shipment.id,
      awb: shipment.awb,
      invoiceNos: [shipment.invoiceNo, guia?.invoiceNumber, guia?.qboDocNumber].filter((value): value is string => Boolean(value)),
    };
  });
}

async function applyGroups(groups: QbInvoiceGroup[], source: "excel" | "quickbooks") {
  const { matched, unmatched } = matchSalesInvoices(groups, await targets());
  let applied = 0;
  for (const item of matched) {
    if (!item.target.guiaId) continue;
    const result = await applyInvoiceLines({
      guiaId: item.target.guiaId,
      invoiceNo: item.group.invoiceNo,
      lines: item.group.lines,
      total: item.group.total,
      source,
    });
    if (result.ok) applied += 1;
  }
  return { applied, unmatched };
}

/** Imports QuickBooks Sales by Customer Detail and writes the matched invoice lines onto the AWBs. */
export async function importSalesByCustomer(formData: FormData) {
  await requireFinance();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) back("Suba el reporte Sales by Customer Detail en Excel o CSV.", "error");
  const rows = await rowsFromUpload(file);
  const groups = parseSalesByCustomerDetail(rows);
  if (groups.length === 0) back("No se encontraron facturas en ese archivo. Use el reporte Sales by Customer Detail.", "error");
  const { applied, unmatched } = await applyGroups(groups, "excel");
  revalidatePath("/guias/invoices");
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/commissions/resumen");
  const review = unmatched
    .slice(0, 12)
    .map((group) => `${group.invoiceNo} ${group.customer} ${group.total.toFixed(2)}`)
    .join("; ");
  back(
    unmatched.length
      ? `Se importaron ${applied} facturas. Sin cruzar: ${unmatched.length}. ${review}`
      : `Se importaron ${applied} facturas de QuickBooks.`,
    unmatched.length ? "error" : "notice",
  );
}

/** Pulls one QuickBooks invoice by number and writes its lines onto the AWB. */
export async function pullQuickBooksInvoice(formData: FormData) {
  await requireFinance();
  const guiaId = text(formData.get("guiaId"));
  const invoiceNo = text(formData.get("invoiceNo"));
  const guia = await prisma.airWaybillDocument.findUnique({ where: { id: guiaId }, select: { id: true, agentKey: true } });
  if (!guia) redirect("/guias");
  const agentKey = companyKeyOrNull(guia.agentKey);
  if (!agentKey) redirect(`/guias/${guiaId}?error=${encodeURIComponent("No se puede leer QuickBooks para esta guía.")}`);
  const access = await accessForCompany(agentKey);
  if (!access) redirect(`/guias/${guiaId}?error=${encodeURIComponent("QuickBooks no está conectado. Suba el reporte Sales by Customer Detail.")}`);
  const pulled = await fetchQuickBooksInvoice({ docNumber: invoiceNo, realmId: access.realmId, accessToken: access.accessToken });
  if (!pulled.ok) redirect(`/guias/${guiaId}?error=${encodeURIComponent(pulled.error)}`);
  const applied = await applyInvoiceLines({
    guiaId,
    invoiceNo: pulled.invoice.docNumber,
    lines: pulled.invoice.lines,
    total: pulled.invoice.total,
    source: "quickbooks",
  });
  if (!applied.ok) redirect(`/guias/${guiaId}?error=${encodeURIComponent(applied.error)}`);
  revalidatePath(`/guias/${guiaId}`);
  revalidatePath("/guias/commissions/resumen");
  redirect(`/guias/${guiaId}?saved=1`);
}

/** Saves the editable invoice lines of an AWB. The total is the sum of the lines. */
export async function saveGuiaInvoiceLines(formData: FormData) {
  await requireFinance();
  const guiaId = text(formData.get("guiaId"));
  const invoiceNo = text(formData.get("invoiceNo"));
  const products = formData.getAll("product").map(String);
  const descriptions = formData.getAll("description").map(String);
  const quantities = formData.getAll("qty").map(String);
  const rates = formData.getAll("rate").map(String);
  const lines = [];
  for (let index = 0; index < products.length; index += 1) {
    const product = products[index].trim();
    const rate = Number((rates[index] ?? "").replace(/[$,\s]/g, ""));
    const qty = Number((quantities[index] ?? "").replace(/[$,\s]/g, "") || "1");
    if (!product && !Number.isFinite(rate)) continue;
    if (!product || !Number.isFinite(rate) || !Number.isFinite(qty)) {
      redirect(`/guias/${guiaId}?error=${encodeURIComponent("Cada línea necesita producto, cantidad y tarifa.")}`);
    }
    lines.push({ product, description: (descriptions[index] ?? "").trim(), qty, rate, amount: Math.round(qty * rate * 100) / 100 });
  }
  const total = Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  const applied = await applyInvoiceLines({ guiaId, invoiceNo, lines, total, source: "app" });
  if (!applied.ok) redirect(`/guias/${guiaId}?error=${encodeURIComponent(applied.error)}`);
  revalidatePath(`/guias/${guiaId}`);
  revalidatePath("/guias/commissions/resumen");
  redirect(`/guias/${guiaId}?saved=1`);
}
