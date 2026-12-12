// Where each AWB's cargo is (its flight and airline side), set by dispatch or the
// owning customer. Kept on the request as a map by AWB number, apart from awbLines, so
// editing, reordering or re-saving the lines never loses it. Pure, for unit tests.

const { awbKey } = require("./awbLogic");

const CARGO_STATUSES = ["departed", "in_route", "arrived", "ready_for_pickup"];

// An empty status clears it.
function planCargoStatus(request, role, uid, awbNumber, status) {
  if (!request) return { ok: false, message: "Trip request not found." };
  const isOwner = role === "customer" && request.customerId === uid;
  if (role !== "admin" && !isOwner) return { ok: false, message: "You can't change this AWB's status." };
  if (request.status === "cancelled") return { ok: false, message: "This trip request was cancelled." };
  const key = awbKey(awbNumber);
  const onRequest = !!key && (request.awbLines || []).some((l) => awbKey(l.awbNumber) === key);
  if (!onRequest) return { ok: false, message: "That AWB isn't on this trip request." };
  if (!status) return { ok: true, key, status: null };
  if (!CARGO_STATUSES.includes(status)) return { ok: false, message: "Pick a status from the list." };
  return { ok: true, key, status };
}

// The drivers to tell when an AWB's cargo has just become ready for pick up: one entry per driver,
// with the AWBs of the lines assigned to them. Only a change to ready for pick up counts, so saving
// the same status again, or moving to another one, tells nobody. A finished line has nothing left to do.
function readyForPickupNotices(before, after) {
  if (!before || !after || after.status === "cancelled") return [];
  const was = before.cargoStatus || {};
  const now = after.cargoStatus || {};
  const ready = (map, key) => !!map[key] && map[key].status === "ready_for_pickup";
  const keys = Object.keys(now).filter((key) => ready(now, key) && !ready(was, key));
  if (keys.length === 0) return [];
  const byDriver = new Map();
  for (const key of keys) {
    for (const line of after.awbLines || []) {
      if (!line || awbKey(line.awbNumber) !== key || !line.assignedDriverId || line.status === "completed") continue;
      const entry = byDriver.get(line.assignedDriverId) || { driverId: line.assignedDriverId, awbNumbers: [] };
      if (!entry.awbNumbers.includes(line.awbNumber)) entry.awbNumbers.push(line.awbNumber);
      byDriver.set(line.assignedDriverId, entry);
    }
  }
  return [...byDriver.values()];
}

// The push the driver gets.
function readyForPickupText(request, awbNumbers) {
  const route = request && request.from && request.to ? ` (${request.from} → ${request.to})` : "";
  return awbNumbers.length === 1
    ? `AWB ${awbNumbers[0]} is ready for pick up${route}.`
    : `AWBs ${awbNumbers.join(", ")} are ready for pick up${route}.`;
}

module.exports = { CARGO_STATUSES, planCargoStatus, readyForPickupNotices, readyForPickupText };
