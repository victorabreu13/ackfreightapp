import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newAwbLine, TripRequest } from "../types";
import { clientAwbsFromRequests, clientStage, mergeAwbRows } from "./awbTracking";

function request(overrides: Partial<TripRequest> = {}): TripRequest {
  const line = {
    ...newAwbLine(),
    awbNumber: "369-11818682",
    qtyPieces: 90,
    kilograms: 1960,
    status: "picked_up" as const,
    assignedDriverId: "d1",
    assignedDriverName: "Jhovanny Barazarte",
  };
  return {
    id: "r1",
    customerId: "kope",
    customerName: "KOPE LOGISTICS",
    customerEmail: "ops@kope.example",
    submittedAt: 1,
    tripDate: "2026-12-04",
    from: "Atlas",
    pickupTime: "22:10",
    to: "KOPE LOGISTICS",
    personRequesting: "Kope feed",
    awbLines: [line],
    importFeeFiles: [],
    assignedDriverIds: ["d1"],
    assignedDriverNames: ["Jhovanny Barazarte"],
    status: "in_progress",
    createdAt: 1,
    updatedAt: 1,
    quotedAmount: 4800,
    quoteStatus: "quoted",
    quoteBasis: "perTrip",
    source: "kope-feed",
    kopeLines: {
      "36911818682": { endCustomer: "IVI Logistics", flight: "5Y8106", origin: "PVG", pieces: 90, kilograms: 1960 },
    },
    ...overrides,
  };
}

describe("client AWB status", () => {
  it("follows the trip, and shows invoiced freight as delivered", () => {
    const row = clientAwbsFromRequests([request()])[0];
    assert.equal(row.awbNumber, "369-11818682");
    assert.equal(row.endCustomer, "IVI Logistics");
    assert.equal(row.from, "Atlas");
    assert.equal(row.to, "KOPE LOGISTICS");
    assert.equal(row.pieces, 90);
    assert.equal(row.kilograms, 1960);
    assert.equal(row.stage, "in_transit");
    assert.equal(row.driverName, "Jhovanny Barazarte");
    assert.equal("quotedAmount" in row, false);
    assert.equal("quoteStatus" in row, false);

    const invoiced = clientAwbsFromRequests([
      request({
        status: "invoiced",
        awbLines: [{ ...request().awbLines[0], status: "completed" }],
      }),
    ])[0];
    assert.equal(invoiced.stage, "delivered");
    assert.equal(clientStage({ status: "cancelled" }, { status: "picked_up" }), "cancelled");
    assert.equal(clientStage({ status: "submitted" }, { status: "submitted" }), "requested");
    assert.equal(clientStage({ status: "assigned" }, { status: "assigned" }), "assigned");
    assert.equal(clientStage({ status: "in_progress" }, { status: "in_progress" }), "to_pickup");
  });

  it("keeps an end customer's row only when this account does not already own it", () => {
    const own = clientAwbsFromRequests([request()]);
    const merged = mergeAwbRows(own, [
      { awbNumber: "369-11818682", endCustomer: "IVI Logistics", stage: "delivered" },
      {
        awbNumber: "180-22222222",
        endCustomer: "Temu",
        from: "Atlas",
        to: "KOPE LOGISTICS",
        tripDate: "2026-12-06",
        stage: "requested",
        pieces: 3,
        kilograms: 40,
      },
    ]);
    assert.equal(merged.length, 2);
    assert.equal(merged.find((row) => row.key === "36911818682")!.stage, "in_transit");
    const temu = merged.find((row) => row.awbNumber === "180-22222222")!;
    assert.equal(temu.stage, "requested");
    assert.equal(temu.requestId, null);
    assert.equal("quotedAmount" in temu, false);
  });
});
