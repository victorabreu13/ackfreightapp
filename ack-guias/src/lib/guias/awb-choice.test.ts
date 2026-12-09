import assert from "node:assert/strict";
import test from "node:test";
import { awbChoiceLabel, pickupDocument, type PickupData } from "@/lib/guias/awb-choice";

test("an open AWB reads as its number or Draft, the client, the destination and the day", () => {
  const createdAt = new Date("2026-12-07T15:00:00Z");
  assert.equal(awbChoiceLabel({ awb: "045-52890364", clientLabel: "PACIFIKO, LLC", destination: "gua", createdAt }), "045-52890364 · PACIFIKO, LLC · GUA · 12/07");
  assert.equal(awbChoiceLabel({ awb: "", clientLabel: null, destination: null, createdAt }), "Draft · No client · 12/07");
});

const awb = {
  awb: "045-52890364",
  shipperName: "FIRST SHIPPER",
  shipperAddress: "1 FIRST ST",
  consigneeName: "CONSIGNEE SA",
  consigneeAddress: "GUATEMALA",
  destination: "GUA",
  truckerName: "KOPE",
  pickupTruckerName: "KOPE",
  truckerPhone: "305",
  driverName: "JOSE",
  pickupNotes: "first notes",
  packageType: "Pallet",
  lines: [
    { id: "b", pieces: 9, grossWeight: 900, chargeableWeight: 950, nature: "ALL CARGO", sortOrder: 1, rate: 2 },
    { id: "a", pieces: 4, grossWeight: 400, chargeableWeight: 400, nature: "FIRST CARGO", sortOrder: 0, rate: 2 },
  ],
};
const second: PickupData = {
  shipperName: "SECOND SHIPPER",
  shipperAddress: "2 SECOND AVE",
  consigneeName: null,
  consigneeAddress: null,
  destination: null,
  pieces: 5,
  packageType: "Boxes",
  weightKg: 500,
  description: "SECOND CARGO",
  truckerName: "OTHER TRUCKS",
  truckerPhone: null,
  driverName: null,
  notes: "dock 4",
};

test("the pickup order of a second pickup prints that pickup, on the AWB it joined", () => {
  const printed = pickupDocument(awb, second);
  assert.equal(printed.awb, "045-52890364");
  assert.equal(printed.shipperName, "SECOND SHIPPER");
  assert.equal(printed.shipperAddress, "2 SECOND AVE");
  // What the pickup leaves empty is the AWB.
  assert.equal(printed.consigneeName, "CONSIGNEE SA");
  assert.equal(printed.destination, "GUA");
  assert.equal(printed.truckerPhone, "305");
  assert.equal(printed.pickupTruckerName, "OTHER TRUCKS");
  assert.equal(printed.pickupNotes, "dock 4");
  assert.equal(printed.packageType, "Boxes");
  // One line, with the pieces and kilos of this pickup, built on the first line of the AWB.
  assert.equal(printed.lines.length, 1);
  assert.deepEqual(printed.lines[0], { id: "a", pieces: 5, grossWeight: 500, chargeableWeight: 500, nature: "SECOND CARGO", sortOrder: 0, rate: 2 });
  // The AWB itself is not changed.
  assert.equal(awb.shipperName, "FIRST SHIPPER");
  assert.equal(awb.lines.length, 2);
});

test("a pickup with no pieces, kilos or goods does not print the totals of the AWB", () => {
  const printed = pickupDocument(awb, { ...second, pieces: null, weightKg: null, description: null });
  assert.equal(printed.lines[0].nature, "—");
  assert.equal(printed.lines[0].pieces, null);
});
