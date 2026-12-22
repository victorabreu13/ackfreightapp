import { NextResponse } from "next/server";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isoDay } from "@/lib/guias/acct-format";
import { commissionOf } from "@/lib/guias/acct-import";
import { commissionWorkbook } from "@/lib/guias/commission-export";
import { resolveInvoiceNo, type CommissionListRow } from "@/lib/guias/commission-list";

/** The chosen commissions as an Excel file, with the invoice number of the shipment, the ACK invoice or the guía. */
export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user || !canViewFinance(user)) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { ids?: unknown; person?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body.ids.map((id) => String(id)).filter(Boolean).slice(0, 2000) : [];
  if (ids.length === 0) return NextResponse.json({ error: "Choose at least one commission." }, { status: 400 });
  const splits = await prisma.acctSplit.findMany({
    where: { id: { in: ids } },
    include: { shipment: true },
  });
  const byId = new Map(splits.map((split) => [split.id, split]));
  const ordered = ids.map((id) => byId.get(id)).filter((split): split is (typeof splits)[number] => Boolean(split));
  const shipmentIds = [...new Set(ordered.map((split) => split.shipmentId))];
  const guiaIds = [...new Set(ordered.map((split) => split.shipment.guiaId).filter((id): id is string => Boolean(id)))];
  const [invoices, guias] = await Promise.all([
    prisma.invoice.findMany({ where: { shipmentId: { in: shipmentIds } }, select: { shipmentId: true, number: true } }),
    guiaIds.length
      ? prisma.airWaybillDocument.findMany({ where: { id: { in: guiaIds } }, select: { id: true, invoiceNumber: true, qboDocNumber: true } })
      : Promise.resolve([]),
  ]);
  const invoiceOf = new Map(invoices.map((invoice) => [invoice.shipmentId, invoice.number]));
  const guiaOf = new Map(guias.map((guia) => [guia.id, guia]));
  const rows: CommissionListRow[] = ordered.map((split) => {
    const guia = split.shipment.guiaId ? guiaOf.get(split.shipment.guiaId) : undefined;
    return {
      splitId: split.id,
      date: isoDay(split.shipment.date),
      awb: split.shipment.awb,
      client: split.shipment.client,
      airline: split.shipment.airline,
      invoiceNo: resolveInvoiceNo(split.shipment.invoiceNo, invoiceOf.get(split.shipmentId), guia?.invoiceNumber, guia?.qboDocNumber),
      clientPaid: split.shipment.clientPaid,
      profit: split.shipment.profit,
      pct: split.pct,
      commission: commissionOf(split.shipment.profit, split.pct),
      paid: split.paid,
      paidOn: isoDay(split.paidDate),
    };
  });
  const person = String(body?.person ?? "commissions").replace(/[^\w.-]+/g, " ").trim() || "commissions";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const file = await commissionWorkbook(rows);
  return new NextResponse(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="ACK commissions ${person} ${today}.xlsx"`,
      "Cache-Control": "private, no-store",
    },
  });
}
