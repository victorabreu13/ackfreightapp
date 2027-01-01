const test = require("node:test");
const assert = require("node:assert/strict");
const { planCargoStatus } = require("../cargoStatus");

const request = { customerId: "c1", status: "assigned", awbLines: [{ awbNumber: "369-11019116" }] };

test("dispatch and the owning customer set the status; others can't", () => {
  assert.deepEqual(planCargoStatus(request, "admin", "a", "36911019116", "departed"), {
    ok: true,
    key: "36911019116",
    status: "departed",
  });
  assert.equal(planCargoStatus(request, "customer", "c1", "369-11019116", "arrived").ok, true);
  assert.equal(planCargoStatus(request, "customer", "c2", "369-11019116", "arrived").ok, false);
  assert.equal(planCargoStatus(request, "driver", "d", "369-11019116", "arrived").ok, false);
});

test("an empty status clears it; unknown statuses, AWBs and cancelled trips are refused", () => {
  assert.equal(planCargoStatus(request, "admin", "a", "369-11019116", "").status, null);
  assert.equal(planCargoStatus(request, "admin", "a", "369-11019116", "lost").ok, false);
  assert.equal(planCargoStatus(request, "admin", "a", "111-1", "arrived").ok, false);
  assert.equal(planCargoStatus({ ...request, status: "cancelled" }, "admin", "a", "369-11019116", "arrived").ok, false);
  assert.equal(planCargoStatus(null, "admin", "a", "369-11019116", "arrived").ok, false);
});

const { readyForPickupNotices, readyForPickupText } = require("../cargoStatus");

const trip = {
  status: "assigned",
  from: "MIA",
  to: "BOG",
  awbLines: [
    { awbNumber: "369-11019116", assignedDriverId: "d1", status: "assigned" },
    { awbNumber: "369-11019127", assignedDriverId: "d1", status: "assigned" },
    { awbNumber: "369-11019138", assignedDriverId: "d2", status: "assigned" },
    { awbNumber: "369-11019149", assignedDriverId: "d2", status: "completed" },
    { awbNumber: "369-11019150", assignedDriverId: "", status: "assigned" },
  ],
};
const ready = (...keys) => Object.fromEntries(keys.map((key) => [key, { status: "ready_for_pickup", updatedAt: 1, byName: "Victor" }]));

test("the driver of an AWB is told when its cargo becomes ready for pick up", () => {
  const after = { ...trip, cargoStatus: ready("36911019116") };
  assert.deepEqual(readyForPickupNotices(trip, after), [{ driverId: "d1", awbNumbers: ["369-11019116"] }]);
});

test("each driver gets one notice with all of their AWBs", () => {
  const after = { ...trip, cargoStatus: ready("36911019116", "36911019127", "36911019138") };
  assert.deepEqual(readyForPickupNotices(trip, after), [
    { driverId: "d1", awbNumbers: ["369-11019116", "369-11019127"] },
    { driverId: "d2", awbNumbers: ["369-11019138"] },
  ]);
});

test("nobody is told again, or for another status, or for an AWB with no driver or a finished line", () => {
  const already = { ...trip, cargoStatus: ready("36911019116") };
  assert.deepEqual(readyForPickupNotices(already, { ...already, updatedAt: 5 }), []);
  assert.deepEqual(readyForPickupNotices(trip, { ...trip, cargoStatus: { 36911019116: { status: "arrived" } } }), []);
  assert.deepEqual(readyForPickupNotices(already, { ...trip, cargoStatus: { 36911019116: { status: "arrived" } } }), []);
  assert.deepEqual(readyForPickupNotices(trip, { ...trip, cargoStatus: ready("36911019150", "36911019149") }), []);
  assert.deepEqual(readyForPickupNotices(trip, { ...trip, status: "cancelled", cargoStatus: ready("36911019116") }), []);
  assert.deepEqual(readyForPickupNotices(trip, { ...trip, cargoStatus: null }), []);
});

test("the push names the AWB and the route", () => {
  assert.equal(readyForPickupText(trip, ["369-11019116"]), "AWB 369-11019116 is ready for pick up (MIA → BOG).");
  assert.equal(readyForPickupText(trip, ["369-11019116", "369-11019127"]), "AWBs 369-11019116, 369-11019127 are ready for pick up (MIA → BOG).");
  assert.equal(readyForPickupText({}, ["1"]), "AWB 1 is ready for pick up.");
});

const { cargoFollowPatch, effectiveCargoStatus, followStatusForAwb } = require("../cargoStatus");

test("pickup and delivery move the AWB off Ready for pick up", () => {
  const readyTrip = {
    status: "in_progress",
    cargoStatus: ready("36911019116"),
    awbLines: [{ awbNumber: "369-11019116", status: "picked_up" }],
  };
  assert.equal(followStatusForAwb(readyTrip, "369-11019116"), "picked_up");
  assert.equal(effectiveCargoStatus(readyTrip, "369-11019116"), "picked_up");
  assert.equal(cargoFollowPatch(readyTrip, 9)["36911019116"].status, "picked_up");

  const done = {
    status: "completed",
    cargoStatus: ready("36911019116"),
    awbLines: [{ awbNumber: "369-11019116", status: "completed" }],
  };
  assert.equal(effectiveCargoStatus(done, "369-11019116"), "delivered");
  const patch = cargoFollowPatch(done, 11);
  assert.equal(patch["36911019116"].status, "delivered");
  assert.deepEqual(cargoFollowPatch({ ...done, cargoStatus: { ...done.cargoStatus, ...patch } }, 12), {});
});

test("a completed trip marks every AWB delivered, and a second backfill changes nothing", () => {
  const stale = {
    status: "completed",
    cargoStatus: {
      ...ready("36911019116", "36911019127"),
    },
    awbLines: [
      { awbNumber: "369-11019116", status: "completed" },
      { awbNumber: "369-11019127", status: "completed" },
    ],
  };
  const patch = cargoFollowPatch(stale, 20);
  assert.deepEqual(Object.keys(patch).sort(), ["36911019116", "36911019127"]);
  assert.equal(patch["36911019116"].status, "delivered");
  const updated = { ...stale, cargoStatus: { ...stale.cargoStatus, ...patch } };
  assert.deepEqual(cargoFollowPatch(updated, 21), {});
});

test("airline status stays until pickup, and cannot be set after the freight is picked up", () => {
  const waiting = {
    customerId: "c1",
    status: "assigned",
    cargoStatus: ready("36911019116"),
    awbLines: [{ awbNumber: "369-11019116", status: "accepted" }],
  };
  assert.equal(followStatusForAwb(waiting, "369-11019116"), null);
  assert.equal(effectiveCargoStatus(waiting, "369-11019116"), "ready_for_pickup");
  assert.equal(planCargoStatus(waiting, "admin", "a", "369-11019116", "arrived").ok, true);
  assert.deepEqual(cargoFollowPatch(waiting, 3), {});

  const picked = { ...waiting, status: "in_progress", awbLines: [{ awbNumber: "369-11019116", status: "picked_up" }] };
  assert.equal(planCargoStatus(picked, "admin", "a", "369-11019116", "ready_for_pickup").ok, false);
  assert.equal(planCargoStatus(picked, "admin", "a", "369-11019116", "delivered").ok, false);
});

test("a cancelled trip keeps its airline status", () => {
  const cancelled = {
    status: "cancelled",
    cargoStatus: ready("36911019116"),
    awbLines: [{ awbNumber: "369-11019116", status: "completed" }],
  };
  assert.equal(followStatusForAwb(cancelled, "369-11019116"), null);
  assert.deepEqual(cargoFollowPatch(cancelled, 4), {});
  assert.equal(effectiveCargoStatus(cancelled, "369-11019116"), "ready_for_pickup");
});
