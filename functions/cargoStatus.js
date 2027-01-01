// Where each AWB's cargo is (its flight and airline side), set by dispatch or the
// owning customer. Kept on the request as a map by AWB number, apart from awbLines, so
// editing, reordering or re-saving the lines never loses it. Pure, for unit tests.
//
// After the driver picks the freight up, the airline status is no longer the
// truth: the AWB shows Picked up, and Delivered once that AWB (or the whole
// trip) is completed. Those two values are written by the trip lifecycle, not
// chosen from the airline list.

const { awbKey } = require("./awbLogic");

const AIRLINE_STATUSES = ["departed", "in_route", "arrived", "ready_for_pickup"];
const FOLLOW_STATUSES = ["picked_up", "delivered"];
const CARGO_STATUSES = [...AIRLINE_STATUSES, ...FOLLOW_STATUSES];

function linesForKey(request, key) {
  return (request.awbLines || []).filter((line) => line && awbKey(line.awbNumber) === key);
}

/**
 * Picked up once any line of this AWB has been picked up, Delivered once every
 * line of this AWB is completed or the trip itself is completed or invoiced.
 * Cancelled trips keep whatever airline status they had.
 */
function followStatusForAwb(request, awbNumber) {
  if (!request || request.status === "cancelled") return null;
  const key = awbKey(awbNumber);
  const lines = linesForKey(request, key);
  if (!key || lines.length === 0) return null;
  if (request.status === "completed" || request.status === "invoiced" || lines.every((line) => line.status === "completed")) {
    return "delivered";
  }
  if (lines.some((line) => line.status === "picked_up" || line.status === "completed")) return "picked_up";
  return null;
}

/** Status the screen should show: the driver follow-through wins over a stale airline status. */
function effectiveCargoStatus(request, awbNumber) {
  const follow = followStatusForAwb(request, awbNumber);
  if (follow) return follow;
  const key = awbKey(awbNumber);
  const saved = request && request.cargoStatus && key ? request.cargoStatus[key] : null;
  return saved && saved.status ? saved.status : null;
}

/**
 * cargoStatus entries that are missing or stale for AWBs the driver has already
 * picked up or delivered. Empty when the stored map already matches. Safe to
 * run again: a second pass returns {}.
 */
function cargoFollowPatch(request, now = Date.now()) {
  if (!request || request.status === "cancelled") return {};
  const patch = {};
  const seen = new Set();
  for (const line of request.awbLines || []) {
    const key = awbKey(line && line.awbNumber);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const next = followStatusForAwb(request, line.awbNumber);
    if (!next) continue;
    const current = request.cargoStatus && request.cargoStatus[key];
    if (current && current.status === next) continue;
    patch[key] = { status: next, updatedAt: now, byName: "ACK Freight" };
  }
  return patch;
}

// An empty status clears it. Airline statuses cannot be set after pickup.
function planCargoStatus(request, role, uid, awbNumber, status) {
  if (!request) return { ok: false, message: "Trip request not found." };
  const isOwner = role === "customer" && request.customerId === uid;
  if (role !== "admin" && !isOwner) return { ok: false, message: "You can't change this AWB's status." };
  if (request.status === "cancelled") return { ok: false, message: "This trip request was cancelled." };
  const key = awbKey(awbNumber);
  const onRequest = !!key && (request.awbLines || []).some((l) => awbKey(l.awbNumber) === key);
  if (!onRequest) return { ok: false, message: "That AWB isn't on this trip request." };
  if (followStatusForAwb(request, awbNumber)) {
    return { ok: false, message: "This AWB has already been picked up, so its status follows the trip." };
  }
  if (!status) return { ok: true, key, status: null };
  if (!AIRLINE_STATUSES.includes(status)) return { ok: false, message: "Pick a status from the list." };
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

module.exports = {
  AIRLINE_STATUSES,
  CARGO_STATUSES,
  FOLLOW_STATUSES,
  planCargoStatus,
  readyForPickupNotices,
  readyForPickupText,
  followStatusForAwb,
  effectiveCargoStatus,
  cargoFollowPatch,
};
