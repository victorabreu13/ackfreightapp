import { prisma } from "@/lib/db";
import { cents } from "@/lib/guias/acct-engine";
import { soldFromInvoiceLines } from "@/lib/guias/commission-edit";
import { totalsFromShipment } from "@/lib/guias/acct-service";
import { dueDateFor, invoiceLinesFor, totalOf, type InvoiceLineDraft } from "@/lib/guias/invoice-lines";
import { linesData, nextInvoiceNumber, today } from "@/lib/guias/invoice-service";
import { destinationCode } from "@/lib/guias/acct-service";

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

export type AppliedLine = { product: string; description: string; qty: number; rate: number; amount: number; serviceDate?: string | null };

/** Writes the QuickBooks lines onto the AWB invoice and makes the shipment follow that total. */
export async function applyInvoiceLines(input: {
  guiaId: string;
  invoiceNo: string;
  lines: AppliedLine[];
  total: number;
  source: "quickbooks" | "excel" | "app";
}): Promise<{ ok: true; total: number } | { ok: false; error: string }> {
  const guia = await prisma.airWaybillDocument.findUnique({ where: { id: input.guiaId }, select: { id: true, awb: true, departure: true, guiaClientId: true, clientLabel: true } });
  if (!guia) return { ok: false, error: "No se encontró la guía." };
  const shipment = await prisma.acctShipment.findUnique({ where: { guiaId: guia.id } });
  if (!shipment) return { ok: false, error: `La guía ${guia.awb} no tiene fila de contabilidad.` };
  const lines: InvoiceLineDraft[] = input.lines.map((line) => ({
    serviceDate: line.serviceDate ?? null,
    product: line.product.trim().toUpperCase() || "OTHER CHARGES",
    description: line.description,
    qty: line.qty,
    rate: line.rate,
    amount: cents(line.amount),
  }));
  if (lines.length === 0) return { ok: false, error: "La factura no tiene líneas." };
  const lineTotal = totalOf(lines);
  const total = cents(input.total || lineTotal);
  const existing = await prisma.invoice.findUnique({ where: { shipmentId: shipment.id }, select: { id: true, status: true } });
  const invoiceDate = today();
  if (existing) {
    await prisma.$transaction([
      prisma.invoiceLine.deleteMany({ where: { invoiceId: existing.id } }),
      prisma.invoice.update({
        where: { id: existing.id },
        data: { total, qboDocNumber: input.invoiceNo, source: input.source, lines: { create: linesData(lines) } },
      }),
    ]);
  } else {
    const digits = input.invoiceNo.replace(/\D/g, "");
    const number = digits ? Number(digits) : await nextInvoiceNumber();
    const taken = await prisma.invoice.findUnique({ where: { number }, select: { id: true } });
    await prisma.invoice.create({
      data: {
        number: taken ? await nextInvoiceNumber() : number,
        shipmentId: shipment.id,
        guiaId: guia.id,
        guiaClientId: guia.guiaClientId,
        client: shipment.client,
        billToName: shipment.client,
        awb: guia.awb,
        invoiceDate: day(invoiceDate),
        dueDate: day(dueDateFor(invoiceDate)),
        status: "draft",
        total,
        qboDocNumber: input.invoiceNo,
        source: input.source,
        lines: { create: linesData(lines) },
      },
    });
  }
  const sold = soldFromInvoiceLines(lines);
  const changed = { ...shipment, ...sold, invoicedOverride: total };
  const totals = totalsFromShipment(changed);
  await prisma.acctShipment.update({
    where: { id: shipment.id },
    data: {
      ...sold,
      invoicedOverride: total,
      ...totals,
      invoiced: total,
      profit: cents(total - totals.costTotal),
      invoiceNo: input.invoiceNo,
      qbInvoiceTotal: total,
      qbInvoiceSource: input.source,
    },
  });
  await prisma.airWaybillDocument.update({
    where: { id: guia.id },
    data: {
      invoiceNumber: input.invoiceNo || undefined,
      invoiceAmount: total,
      ...(input.source === "app" ? {} : { qboDocNumber: input.invoiceNo }),
    },
  });
  return { ok: true, total };
}

/**
 * Existing AWBs keep the freight they already had: if the invoice has no lines yet, the current charges become lines,
 * and the freight amount becomes the AIRFREIGHT line. The commission stays pending until the real costs are entered.
 */
export async function materializeShipmentInvoice(guiaId: string): Promise<void> {
  const shipment = await prisma.acctShipment.findUnique({ where: { guiaId } });
  if (!shipment) return;
  const invoice = await prisma.invoice.findUnique({ where: { shipmentId: shipment.id }, include: { lines: true } });
  if (invoice && invoice.lines.length > 0) return;
  const guia = await prisma.airWaybillDocument.findUnique({ where: { id: guiaId }, select: { departure: true } });
  const lines = invoiceLinesFor(shipment, { origin: destinationCode(guia?.departure) || "MIA", date: shipment.date.toISOString().slice(0, 10) });
  if (lines.length === 0) return;
  if (invoice) {
    await prisma.invoice.update({ where: { id: invoice.id }, data: { total: totalOf(lines), lines: { create: linesData(lines) } } });
    return;
  }
  await applyInvoiceLines({
    guiaId,
    invoiceNo: shipment.invoiceNo || "",
    lines,
    total: totalOf(lines),
    source: "app",
  });
}
