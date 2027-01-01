import { prisma } from "@/lib/db";
import { airlineOfAwb } from "@/lib/guias/acct-engine";
import { rowFromSource, type AwbReportRow } from "@/lib/guias/awb-report";
import { destinationCode } from "@/lib/guias/acct-service";

const MONTHS: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

/** executedOn is printed as Dec/30/2026. */
export function dayOfExecutedOn(value: string | null | undefined): string {
  const match = (value ?? "").trim().match(/^([A-Za-z]{3})\/(\d{2})\/(\d{4})$/);
  if (!match) return "";
  const month = MONTHS[match[1] ?? ""];
  return month ? `${match[3]}-${month}-${match[2]}` : "";
}

function nyDay(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(date);
}

/** Every AWB of ACK, with the accounting and invoice numbers the report shows. */
export async function loadAwbReportRows(now = new Date()): Promise<AwbReportRow[]> {
  const guias = await prisma.airWaybillDocument.findMany({
    where: { product: "guia", agentKey: "ack" },
    orderBy: { createdAt: "desc" },
    take: 4000,
    include: {
      guiaClient: { select: { name: true } },
      lines: { select: { pieces: true, grossWeight: true, chargeableWeight: true, rate: true } },
    },
  });
  const ids = guias.map((guia) => guia.id);
  const [shipments, invoices, extra] = await Promise.all([
    prisma.acctShipment.findMany({ where: { guiaId: { in: ids } } }),
    prisma.invoice.findMany({ where: { guiaId: { in: ids } }, select: { guiaId: true, number: true, total: true, status: true } }),
    prisma.invoiceAwb.findMany({ where: { guiaId: { in: ids } }, include: { invoice: { select: { number: true, total: true } } } }),
  ]);
  const shipmentOf = new Map(shipments.map((row) => [row.guiaId as string, row]));
  const invoiceOf = new Map(invoices.filter((row) => row.guiaId).map((row) => [row.guiaId as string, row]));
  const extraOf = new Map(extra.map((row) => [row.guiaId, row]));
  const rates = await prisma.clientAgreedRate.findMany({ where: { agentKey: "ack" }, select: { guiaClientId: true, ratePerKg: true } });
  const rateOf = new Map(rates.map((row) => [row.guiaClientId, row.ratePerKg]));

  return guias.map((guia) => {
    const shipment = shipmentOf.get(guia.id);
    const invoice = invoiceOf.get(guia.id) ?? extraOf.get(guia.id)?.invoice;
    const pieces = guia.lines.reduce((sum, line) => sum + (line.pieces ?? 0), 0);
    const gross = guia.lines.reduce((sum, line) => sum + (line.grossWeight ?? 0), 0);
    const chw = guia.lines.reduce((sum, line) => sum + (line.chargeableWeight ?? 0), 0);
    const origin = destinationCode(guia.departure) || guia.departure || "";
    const dest = destinationCode(guia.destination) || guia.destination || "";
    const invoiceNo = guia.invoiceNumber || guia.qboDocNumber || shipment?.invoiceNo || (invoice ? String(invoice.number) : "");
    const airlineCost = guia.airlineInvoiceTotal ?? shipment?.airlineInvoiceTotal ?? shipment?.airCost ?? null;
    const invoiced = shipment?.invoiced ?? invoice?.total ?? guia.invoiceAmount ?? null;
    const profit = invoiced != null && airlineCost != null ? Math.round((invoiced - (shipment?.costTotal ?? airlineCost)) * 100) / 100 : (shipment?.profit ?? null);
    return rowFromSource(
      {
        id: guia.id,
        date: dayOfExecutedOn(guia.executedOn) || (guia.issuedAt ? nyDay(guia.issuedAt) : nyDay(guia.createdAt)),
        awb: guia.awb,
        client: guia.guiaClient?.name || guia.clientLabel || "",
        route: [origin, dest].filter(Boolean).join("-"),
        airline: shipment?.airline || airlineOfAwb(guia.awb) || guia.carrierName || "",
        pieces,
        gross,
        chw,
        agreedRate: (guia.guiaClientId ? rateOf.get(guia.guiaClientId) : null) ?? shipment?.sellRate ?? guia.lines[0]?.rate ?? null,
        invoiced,
        invoiceNo,
        airlineCost,
        profit: shipment?.profit ?? profit,
        dg: guia.dgDeclarable,
        aesItn: guia.aesItn || "",
        bookedBy: guia.bookedBy || guia.createdBy || "",
        status: guia.status,
        issuedAt: guia.issuedAt,
        createdAt: guia.createdAt,
        invoiceNumber: guia.invoiceNumber,
        qboDocNumber: guia.qboDocNumber,
        shipmentInvoiceNo: shipment?.invoiceNo,
        ackInvoiceNumber: invoice?.number ?? null,
        paid: Boolean(shipment?.clientPaid),
        qboChargeableWeight: guia.qboChargeableWeight,
        chwChangedAfterInvoice: guia.chwChangedAfterInvoice,
      },
      now,
    );
  });
}

export async function loadAwbReportChoices(): Promise<{ clients: string[]; routes: string[]; airlines: string[] }> {
  const rows = await loadAwbReportRows();
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return { clients: unique(rows.map((row) => row.client)), routes: unique(rows.map((row) => row.route)), airlines: unique(rows.map((row) => row.airline)) };
}
