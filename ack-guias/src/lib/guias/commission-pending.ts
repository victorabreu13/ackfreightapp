import { prisma } from "@/lib/db";
import { isManual } from "@/lib/guias/commission-edit";
import { loadArmadoShares } from "@/lib/guias/armado-sheet";
import { armadoAwbKey } from "@/lib/guias/armado-uld";
import { detailFromSource, type SummarySource } from "@/lib/guias/commission-summary";
import { isoDay } from "@/lib/guias/acct-format";

export type ShipmentCost = {
  id: string;
  guiaId: string | null;
  date: Date;
  clientPaidDate: Date | null;
  awb: string;
  client: string;
  invoiceNo: string | null;
  chw: number;
  invoiced: number;
  airline: string;
  uldText: string | null;
  pickupProvider: string | null;
  transferProvider: string | null;
  pickupSold: number;
  pickupCost: number;
  transferSold: number;
  transferCost: number;
  airCost: number;
  handlingCost: number;
  kopeInCost: boolean;
  kopeHandling: number;
  insuranceCost: number;
  otherCost: number;
  airlineInvoiceTotal: number | null;
  tripPickupCost: number | null;
  tripTransferCost: number | null;
  bupCostManual: number | null;
  qbInvoiceTotal: number | null;
  manualFields: string | null;
  airlineClaimOpen: boolean;
  clientPaid: boolean;
};

/** Shipments whose commission cannot be calculated because a real cost is missing. */
export async function pendingCommissionShipments(shipments: ShipmentCost[]): Promise<Set<string>> {
  const guiaIds = shipments.map((row) => row.guiaId).filter((id): id is string => Boolean(id));
  const guias = guiaIds.length
    ? await prisma.airWaybillDocument.findMany({
        where: { id: { in: guiaIds } },
        select: { id: true, bup: true, airlineInvoiceTotal: true, invoiceAmount: true, qboDocNumber: true, qboChargeableWeight: true },
      })
    : [];
  const guiaOf = new Map(guias.map((guia) => [guia.id, guia]));
  const weights = new Map<string, number>();
  for (const shipment of shipments) weights.set(armadoAwbKey(shipment.awb), (weights.get(armadoAwbKey(shipment.awb)) ?? 0) + shipment.chw);
  const armado = await loadArmadoShares((awb) => weights.get(armadoAwbKey(awb)) ?? 0);
  const pending = new Set<string>();
  for (const shipment of shipments) {
    const guia = shipment.guiaId ? guiaOf.get(shipment.guiaId) : undefined;
    const source: SummarySource = {
      shipmentId: shipment.id,
      guiaId: shipment.guiaId,
      date: isoDay(shipment.date),
      clientPaidDate: shipment.clientPaidDate ? isoDay(shipment.clientPaidDate) : null,
      awb: shipment.awb,
      client: shipment.client,
      invoiceNo: shipment.invoiceNo ?? "",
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
      invoiceAmount: guia?.invoiceAmount ?? null,
      qbInvoiceTotal: shipment.qbInvoiceTotal,
      bupCostManual: shipment.bupCostManual,
      clientPaid: shipment.clientPaid,
      splits: [],
    };
    const detail = detailFromSource(source, armado.shares.get(armadoAwbKey(shipment.awb)));
    if (detail.pendingCost) pending.add(shipment.id);
  }
  return pending;
}
