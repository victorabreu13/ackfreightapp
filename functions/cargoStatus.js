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

module.exports = { CARGO_STATUSES, planCargoStatus };
