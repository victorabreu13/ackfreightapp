import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectiveCargoStatus, followStatusForAwb } from "./cargoFollow";
import { AwbLine, TripRequest } from "../types";

function line(status: AwbLine["status"], awbNumber = "369-11019116"): AwbLine {
  return {
    awbNumber,
    qtyPieces: 1,
    type: "Loose",
    kilograms: 10,
    awbFile: null,
    loaFile: null,
    doFile: null,
    assignedDriverId: "d1",
    assignedDriverName: "Dee",
    status,
    priority: "Normal",
  };
}

function request(status: TripRequest["status"], lines: AwbLine[], cargo = "ready_for_pickup"): Pick<TripRequest, "status" | "awbLines" | "cargoStatus"> {
  return {
    status,
    awbLines: lines,
    cargoStatus: { "36911019116": { status: cargo as "ready_for_pickup", updatedAt: 1, byName: "Dispatch" } },
  };
}

describe("AWB cargo status follows the trip", () => {
  it("keeps Ready for pick up until the driver picks the freight up", () => {
    const trip = request("assigned", [line("accepted")]);
    assert.equal(followStatusForAwb(trip, "369-11019116"), null);
    assert.equal(effectiveCargoStatus(trip, "36911019116"), "ready_for_pickup");
  });

  it("shows Picked up after pickup, even if the chip still says Ready for pick up", () => {
    const trip = request("in_progress", [line("picked_up")]);
    assert.equal(effectiveCargoStatus(trip, "369-11019116"), "picked_up");
  });

  it("shows Delivered when the trip is completed", () => {
    const trip = request("completed", [line("completed")]);
    assert.equal(effectiveCargoStatus(trip, "369-11019116"), "delivered");
  });

  it("shows Delivered on an invoiced trip", () => {
    const trip = request("invoiced", [line("completed")]);
    assert.equal(effectiveCargoStatus(trip, "369-11019116"), "delivered");
  });

  it("does not rewrite a cancelled trip", () => {
    const trip = request("cancelled", [line("completed")]);
    assert.equal(followStatusForAwb(trip, "369-11019116"), null);
    assert.equal(effectiveCargoStatus(trip, "369-11019116"), "ready_for_pickup");
  });
});
