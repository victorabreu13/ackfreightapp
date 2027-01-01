import { prisma } from "@/lib/db";
import { isManual } from "@/lib/guias/commission-edit";
import { isoDay } from "@/lib/guias/acct-format";
import { loadArmadoShares } from "@/lib/guias/armado-sheet";
import { armadoAwbKey } from "@/lib/guias/armado-uld";
import {
  buildCommissionSummary,
  type ClientPaymentInput,
  type CommissionSummary,
  type CommissionSummaryFilters,
  type SummarySource,
} from "@/lib/guias/commission-summary";

function dayOf(value: Date | null | undefined): string | null {
  return value ? isoDay(value) : null;
}

/** Every accounting row that can enter the commissions summary, with the real-cost fields the summary reads. */
export async function loadSummarySources(): Promise<SummarySource[]> {
  const houses = new Set((await prisma.acctPerson.findMany({ where: { houseShare: true }, select: { name: true } })).map((person) => person.name));
  const shipments = await prisma.acctShipment.findMany({
    where: { clientPaid: true },
    include: { splits: true },
    orderBy: { date: "asc" },
    take: 4000,
  });
  const guiaIds = shipments.map((row) => row.guiaId).filter((id): id is string => Boolean(id));
  const guias = guiaIds.length
    ? await prisma.airWaybillDocument.findMany({
        where: { id: { in: guiaIds } },
        select: { id: true, bup: true, qboDocNumber: true, qboChargeableWeight: true, invoiceAmount: true, airlineInvoiceTotal: true, invoiceNumber: true },
      })
    : [];
  const guiaOf = new Map(guias.map((guia) => [guia.id, guia]));
  const invoices = await prisma.invoice.findMany({
    where: { shipmentId: { in: shipments.map((row) => row.id) } },
    select: { shipmentId: true, number: true, total: true },
  });
  const invoiceOf = new Map(invoices.map((invoice) => [invoice.shipmentId as string, invoice]));

  return shipments.map((shipment) => {
    const guia = shipment.guiaId ? guiaOf.get(shipment.guiaId) : undefined;
    const invoice = invoiceOf.get(shipment.id);
    const invoiceNo = guia?.qboDocNumber || shipment.invoiceNo || guia?.invoiceNumber || (invoice ? String(invoice.number) : "");
    return {
      shipmentId: shipment.id,
      guiaId: shipment.guiaId,
      date: isoDay(shipment.date),
      clientPaidDate: dayOf(shipment.clientPaidDate),
      awb: shipment.awb,
      client: shipment.client,
      invoiceNo,
      chw: shipment.chw,
      invoiced: shipment.invoiced,
      airline: shipment.airline,
      bup: Boolean(guia?.bup) || Boolean(shipment.uldText && shipment.uldText !== "Loose"),
      uldText: shipment.uldText,
      pickupNeeded: Boolean(shipment.pickupProvider) || shipment.pickupSold > 0 || shipment.pickupCost > 0,
      transferNeeded: Boolean(shipment.transferProvider) || shipment.transferSold > 0 || shipment.transferCost > 0,
      kopeInCost: shipment.kopeInCost,
      kopeHandling: shipment.kopeHandling,
      insuranceCost: shipment.insuranceCost,
      otherCost: shipment.otherCost,
      airlineInvoiceTotal: guia?.airlineInvoiceTotal ?? shipment.airlineInvoiceTotal,
      airCostManual: isManual(shipment.manualFields, "airCost") ? shipment.airCost : null,
      tripPickupCost: shipment.tripPickupCost,
      pickupCostManual: isManual(shipment.manualFields, "pickupCost") ? shipment.pickupCost : null,
      tripTransferCost: shipment.tripTransferCost,
      transferCostManual: isManual(shipment.manualFields, "transferCost") ? shipment.transferCost : null,
      handlingCostManual: isManual(shipment.manualFields, "handlingCost") ? shipment.handlingCost : null,
      airlineClaimOpen: shipment.airlineClaimOpen,
      qboChargeableWeight: guia?.qboChargeableWeight ?? null,
      qboDocNumber: guia?.qboDocNumber ?? null,
      invoiceAmount: guia?.invoiceAmount ?? invoice?.total ?? null,
      qbInvoiceTotal: shipment.qbInvoiceTotal,
      bupCostManual: shipment.bupCostManual,
      clientPaid: shipment.clientPaid,
      splits: shipment.splits.map((split) => ({ id: split.id, payee: split.payee, pct: split.pct, paid: split.paid, house: houses.has(split.payee) })),
    };
  });
}

export async function loadClientPayments(): Promise<ClientPaymentInput[]> {
  const rows = await prisma.clientPayment.findMany({ orderBy: { paidOn: "asc" } });
  return rows.map((row) => ({ paidOn: isoDay(row.paidOn), client: row.client, amount: row.amount, invoices: row.invoices, reference: row.reference }));
}

export async function loadCommissionSummary(filters: CommissionSummaryFilters): Promise<CommissionSummary & { armadoSource: string; armadoError: string | null }> {
  const sources = await loadSummarySources();
  const weights = new Map<string, number>();
  for (const source of sources) {
    const key = armadoAwbKey(source.awb);
    weights.set(key, (weights.get(key) ?? 0) + source.chw);
  }
  const armado = await loadArmadoShares((awb) => weights.get(armadoAwbKey(awb)) ?? 0);
  const payments = await loadClientPayments();
  const summary = buildCommissionSummary({ filters, sources, armado: armado.shares, payments });
  return { ...summary, armadoSource: armado.source, armadoError: armado.error };
}
