/**
 * An AWB can carry several pickups and several warehouse receipts. A new pickup either starts its own AWB draft or is
 * added to an AWB that already exists; a new receipt can be added to an existing AWB too. This file has no database: it
 * names the AWBs in the lists, and builds the pickup order of one pickup when its AWB has more than one.
 */

export type AwbChoice = { id: string; label: string };

/** How an open AWB reads in the lists: its number (or Draft), the client, the destination and the day it was created. */
export function awbChoiceLabel(row: { awb: string; clientLabel: string | null; destination: string | null; createdAt: Date }): string {
  const day = row.createdAt.toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", timeZone: "America/New_York" });
  return [row.awb.trim() || "Draft", row.clientLabel?.trim() || "No client", row.destination?.trim().toUpperCase() || "", day].filter(Boolean).join(" · ");
}

export type PickupData = {
  shipperName: string;
  shipperAddress: string;
  consigneeName: string | null;
  consigneeAddress: string | null;
  destination: string | null;
  pieces: number | null;
  packageType: string | null;
  weightKg: number | null;
  description: string | null;
  truckerName: string | null;
  truckerPhone: string | null;
  driverName: string | null;
  notes: string | null;
};

type PickupLine = { pieces: number | null; grossWeight: number | null; chargeableWeight: number | null; nature: string | null; sortOrder: number };
type PickupDoc<L extends PickupLine> = {
  shipperName: string | null;
  shipperAddress: string | null;
  consigneeName: string | null;
  consigneeAddress: string | null;
  destination: string | null;
  truckerName: string | null;
  pickupTruckerName: string | null;
  truckerPhone: string | null;
  driverName: string | null;
  pickupNotes: string | null;
  packageType: string | null;
  lines: L[];
};

/**
 * The AWB as the pickup order of one of its pickups prints it: where that pickup is collected, its pieces, kilos and
 * goods, its trucker and its notes. The rest (the number, the airline, the consignee when the pickup has none) is the AWB.
 */
export function pickupDocument<L extends PickupLine, D extends PickupDoc<L>>(document: D, pickup: PickupData): D {
  const first = [...document.lines].sort((a, b) => a.sortOrder - b.sortOrder)[0];
  const empty = pickup.pieces == null && pickup.weightKg == null && !pickup.description?.trim();
  const lines = first
    ? [{ ...first, pieces: pickup.pieces, grossWeight: pickup.weightKg, chargeableWeight: pickup.weightKg, nature: empty ? "—" : pickup.description ?? "" }]
    : document.lines;
  return {
    ...document,
    shipperName: pickup.shipperName,
    shipperAddress: pickup.shipperAddress,
    consigneeName: pickup.consigneeName ?? document.consigneeName,
    consigneeAddress: pickup.consigneeAddress ?? document.consigneeAddress,
    destination: pickup.destination ?? document.destination,
    truckerName: pickup.truckerName ?? document.truckerName,
    pickupTruckerName: pickup.truckerName ?? document.pickupTruckerName,
    truckerPhone: pickup.truckerPhone ?? document.truckerPhone,
    driverName: pickup.driverName ?? document.driverName,
    pickupNotes: pickup.notes,
    packageType: pickup.packageType ?? document.packageType,
    lines,
  };
}
