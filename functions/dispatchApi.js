// Keyed write API for ACK Freight dispatch.
//
// Writes the same Firestore documents the dispatch screens write, so the
// existing triggers still do their jobs (driver push on assignment, pay
// snapshot, quote and route on create). This function never sends mail and
// never runs the screen's save-and-notify action, which emails the customer.
// A notify parameter is rejected before any write.

const crypto = require("crypto");
const { defineSecret } = require("firebase-functions/params");
const { quoteForRequest } = require("./quote");
const {
  applyAssignment,
  applyRemoveLine,
  awbKey,
  driverStillOnTrip,
  driversGainingAwbLines,
} = require("./awbLogic");
const { defaultDriver, planAddLines, sameRequestDuplicates } = require("./addAwbs");
const { cleanDetailChanges, planTripLogFollow, planUpdateAwbDetails } = require("./awbDetails");
const { planReassignCompleted, planReassignTripLog } = require("./reassignCompleted");
const { moveLockedPay, payDocId, writeSnapshot } = require("./payStore");
const { readyForPickupNotices } = require("./cargoStatus");
const { diffTripDetails, validateTripDetails } = require("./tripEdit");
const w = require("./dispatchWrite");

const DISPATCH_WRITE_API_KEY = defineSecret("ACK_DISPATCH_WRITE_API_KEY");

class ApiError extends Error {
  constructor(status, body) {
    super(body && body.detail ? body.detail : "error");
    this.status = status;
    this.body = body;
  }
}

function statusFor(error) {
  switch (error) {
    case "not_found":
      return 404;
    case "awb_in_use":
    case "last_line":
    case "backward_status":
    case "slot_filled":
    case "conflict":
    case "cancelled":
    case "inactive_driver":
    case "driver_required":
      return 409;
    case "payload_too_large":
      return 413;
    case "unsupported_file":
      return 415;
    case "request_delete_forbidden":
      return 405;
    default:
      return 400;
  }
}

function reject(result) {
  if (result && result.ok) return result;
  const body = { error: result.error || "bad_request", detail: result.detail || "Bad request." };
  if (result.awbs) body.awbs = result.awbs;
  if (result.requests) body.requests = result.requests;
  throw new ApiError(statusFor(body.error), body);
}

function header(req, name) {
  if (req && typeof req.get === "function") {
    const value = req.get(name);
    if (value) return value;
  }
  const headers = (req && req.headers) || {};
  return headers[name] || headers[name.toLowerCase()] || "";
}

function bearer(req) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(String(header(req, "authorization") || ""));
  return match ? match[1] : "";
}

function keysMatch(provided, expected) {
  if (!provided || !expected) return false;
  const hash = (value) => crypto.createHash("sha256").update(String(value), "utf8").digest();
  return crypto.timingSafeEqual(hash(provided), hash(expected));
}

function requestPath(req) {
  let path = req && typeof req.path === "string" && req.path ? req.path : String((req && req.url) || "/");
  const q = path.indexOf("?");
  if (q !== -1) path = path.slice(0, q);
  if (path.indexOf("://") !== -1) {
    try {
      path = new URL(path).pathname;
    } catch (err) {
      path = "/";
    }
  }
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  if (path === "/dispatchApi") path = "/";
  else if (path.indexOf("/dispatchApi/") === 0) path = path.slice("/dispatchApi".length);
  return path || "/";
}

function queryMap(req) {
  if (req && req.query && typeof req.query === "object") return req.query;
  const url = String((req && req.url) || "");
  const i = url.indexOf("?");
  if (i < 0) return {};
  const params = new URLSearchParams(url.slice(i + 1));
  const out = {};
  for (const [key, value] of params.entries()) out[key] = value;
  return out;
}

function singleParam(q, name) {
  const value = q ? q[name] : "";
  if (Array.isArray(value)) return String(value[0] == null ? "" : value[0]).trim();
  return value == null ? "" : String(value).trim();
}

function send(res, status, body, headers) {
  if (res.headersSent) return;
  if (typeof res.setHeader === "function") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (headers) {
      for (const name of Object.keys(headers)) res.setHeader(name, headers[name]);
    }
  }
  res.statusCode = status;
  if (typeof res.status === "function") res.status(status);
  if (typeof res.json === "function") res.json(body);
  else if (typeof res.end === "function") res.end(JSON.stringify(body));
}

function contentType(req) {
  return String(header(req, "content-type") || "");
}

function readJsonBody(req) {
  if (w.hasForbiddenKey(req && req.body) || (req && req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body))) {
    if (Array.isArray(req.body)) return { __invalid: true };
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  }
  const raw = req && (req.rawBody || (typeof req.body === "string" ? req.body : ""));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { __invalid: true };
    return parsed;
  } catch (err) {
    return { __invalidJson: true };
  }
}

function assertJson(body) {
  if (body && body.__invalidJson) throw new ApiError(400, { error: "bad_request", detail: "Body is not valid JSON." });
  if (body && body.__invalid) throw new ApiError(400, { error: "bad_request", detail: "Request body must be a JSON object." });
  return body || {};
}

function audit(what, requestId, before, after, now) {
  return {
    who: w.ACTOR,
    what,
    at: now,
    requestId: requestId || null,
    before: before == null ? null : before,
    after: after == null ? null : after,
  };
}

function lineIndex(raw) {
  if (!/^\d+$/.test(String(raw == null ? "" : raw))) return -1;
  const n = Number(raw);
  return n >= 0 && n <= 1000 ? n : -1;
}

function normalizeSlot(raw) {
  const slot = String(raw || "").toLowerCase();
  if (slot === "awb") return "awb";
  if (slot === "do" || slot === "delivery-order" || slot === "delivery_order" || slot === "ticket") return "do";
  if (slot === "loa" || slot === "letter" || slot === "letter-of-authorization") return "loa";
  return "";
}

async function loadCustomer(db, id) {
  const snap = await db.collection("users").doc(id).get();
  if (!snap.exists) throw new ApiError(404, { error: "not_found", detail: "That customer wasn't found." });
  const data = snap.data() || {};
  if (data.role !== "customer") {
    throw new ApiError(400, { error: "bad_request", detail: "customer_id is not a customer." });
  }
  return { id: snap.id, name: String(data.name || ""), email: String(data.email || ""), profile: data };
}

async function loadDriver(db, id) {
  if (!id || typeof id !== "string") {
    throw new ApiError(400, { error: "bad_request", detail: "driver_id must be a driver uid or null." });
  }
  const snap = await db.collection("users").doc(id).get();
  if (!snap.exists) throw new ApiError(404, { error: "not_found", detail: "That driver wasn't found." });
  const data = snap.data() || {};
  if (data.role !== "driver") throw new ApiError(400, { error: "bad_request", detail: "That person isn't a driver." });
  if (data.active === false) {
    throw new ApiError(409, { error: "inactive_driver", detail: "That driver is inactive and can't be assigned." });
  }
  return { id: snap.id, name: String(data.name || ""), email: String(data.email || "") };
}

async function awbConflicts(db, tx, keys, exceptId) {
  const hits = [];
  for (const key of keys) {
    const query = db.collection("tripRequests").where("awbKeys", "array-contains", key);
    const snap = tx ? await tx.get(query) : await query.get();
    for (const doc of snap.docs) {
      if (doc.id === exceptId) continue;
      const data = doc.data() || {};
      if (data.status === "cancelled") continue;
      const typed = (data.awbLines || []).find((line) => awbKey(line.awbNumber) === key);
      hits.push({ key, awb: typed ? typed.awbNumber : key, requestId: doc.id });
    }
  }
  return hits;
}

function conflictError(hits) {
  const awbs = [...new Set(hits.map((hit) => hit.awb))];
  const requests = [...new Set(hits.map((hit) => hit.requestId))];
  const noun = awbs.length === 1 ? "is" : "are";
  return {
    ok: false,
    error: "awb_in_use",
    detail: `AWB ${awbs.join(", ")} ${noun} already on another trip request.`,
    awbs,
    requests,
  };
}

async function saveNewPlaces(db, names, now) {
  const saved = [];
  for (const name of names) {
    const place = w.placeToSave(name);
    if (!place) continue;
    const ref = db.collection("places").doc(place.key);
    const snap = await ref.get();
    if (snap.exists) continue;
    await ref.set({ name: place.name, createdBy: w.ACTOR, createdAt: now });
    saved.push(place.name);
  }
  return saved;
}

async function restampQuote(db, ref, request) {
  const customerSnap = request.customerId ? await db.collection("users").doc(request.customerId).get() : null;
  const profile = customerSnap && customerSnap.exists ? customerSnap.data() : null;
  const quote = quoteForRequest(profile, request.awbLines);
  await ref.update({
    quotedAmount: quote.quotedAmount,
    quoteStatus: quote.quoteStatus,
    quoteBasis: quote.quoteBasis,
  });
  return quote;
}

function requireRequest(snap) {
  if (!snap.exists) throw new ApiError(404, { error: "not_found", detail: "Trip request not found." });
  const data = snap.data() || {};
  if (data.status === "cancelled") {
    throw new ApiError(409, { error: "cancelled", detail: "This trip request was cancelled." });
  }
  return data;
}

async function createRequest(ctx, body) {
  const cleaned = reject(w.cleanCreateBody(body));
  const value = cleaned.value;
  const customer = await loadCustomer(ctx.db, value.customerId);
  const driversById = {};
  for (const line of value.lines) {
    if (line.driverId && !driversById[line.driverId]) driversById[line.driverId] = await loadDriver(ctx.db, line.driverId);
  }
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc();
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  const doc = w.buildCreateDocument(value, customer, driversById, now);
  await ctx.db.runTransaction(async (tx) => {
    const hits = await awbConflicts(ctx.db, tx, value.lines.map((line) => line.key), ref.id);
    if (hits.length) throw reject(conflictError(hits));
    tx.set(ref, doc);
    tx.set(auditRef, audit("create_request", ref.id, null, { id: ref.id, awbs: doc.awbLines.map((line) => line.awbNumber), tripDate: doc.tripDate, from: doc.from, to: doc.to }, now));
  });
  const places = await saveNewPlaces(ctx.db, [value.from, value.to], now);
  const assigned = doc.awbLines.some((line) => line.assignedDriverId);
  return {
    ok: true,
    id: ref.id,
    places_saved: places,
    customer_notified: false,
    driver_push: assigned,
    triggers: ["onTripRequestCreated"],
    request: w.publicRequest(ref.id, doc),
  };
}

async function addLine(ctx, requestId, body) {
  const cleaned = reject(w.cleanAddLineBody(body));
  const line = cleaned.line;
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  let driver;
  if (line.driverId) driver = await loadDriver(ctx.db, line.driverId);
  let outcome;
  await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = requireRequest(snap);
    if (data.status === "invoiced") {
      throw new ApiError(409, { error: "conflict", detail: "This trip was already invoiced. Create a new trip request for more AWBs." });
    }
    const existing = data.awbLines || [];
    if (existing.length >= w.MAX_AWBS) {
      throw new ApiError(400, { error: "awb_limit", detail: `A trip request can have at most ${w.MAX_AWBS} AWBs.` });
    }
    const same = sameRequestDuplicates(existing, [line]);
    if (same.length) {
      throw new ApiError(409, { error: "awb_in_use", detail: `AWB ${same.join(", ")} is already on this trip request.`, awbs: same, requests: [requestId] });
    }
    const hits = await awbConflicts(ctx.db, tx, [line.key], requestId);
    if (hits.length) throw reject(conflictError(hits));
    const chosen = line.driverId === undefined ? defaultDriver(existing) : driver || null;
    const plan = planAddLines(existing, [line], chosen);
    const added = plan.awbLines[plan.firstNewIndex];
    added.lengthIn = line.lengthIn;
    added.widthIn = line.widthIn;
    added.heightIn = line.heightIn;
    added.hazmatClass = line.hazmatClass;
    added.priority = line.priority;
    if (line.notes) added.notes = line.notes;
    tx.update(ref, {
      awbLines: plan.awbLines,
      status: plan.status,
      assignedDriverIds: plan.assignedDriverIds,
      assignedDriverNames: plan.assignedDriverNames,
      awbKeys: w.awbKeysFromLines(plan.status, plan.awbLines),
      updatedAt: now,
    });
    tx.set(
      auditRef,
      audit("add_awb_line", requestId, { count: existing.length }, { awb: line.awbNumber, index: plan.firstNewIndex, driverId: chosen ? chosen.id : null }, now)
    );
    outcome = { data, plan, driver: chosen };
  });
  const after = { ...outcome.data, awbLines: outcome.plan.awbLines, status: outcome.plan.status };
  let quote = null;
  try {
    quote = await restampQuote(ctx.db, ref, after);
  } catch (err) {
    quote = null;
  }
  const gained = driversGainingAwbLines(outcome.data.awbLines || [], outcome.plan.awbLines);
  return {
    ok: true,
    id: requestId,
    index: outcome.plan.firstNewIndex,
    customer_notified: false,
    driver_push: gained.length > 0,
    triggers: gained.length ? ["onTripRequestAssigned", "onTripRequestDriverPay"] : ["onTripRequestDriverPay"],
    quote_status: quote ? quote.quoteStatus : null,
    request: w.publicRequest(requestId, after),
  };
}

async function updateLine(ctx, requestId, index, body) {
  const cleaned = reject(w.cleanLinePatch(body));
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  let outcome;
  await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = requireRequest(snap);
    if (data.status === "invoiced") {
      throw new ApiError(409, { error: "conflict", detail: "This trip was already invoiced. Mark it as not invoiced first, then change it." });
    }
    const lines = data.awbLines || [];
    if (!lines[index]) throw new ApiError(404, { error: "not_found", detail: "That AWB isn't on this trip request." });
    let nextLines = lines;
    let plan = null;
    let tripFollowed = false;
    if (Object.keys(cleaned.changes).length) {
      const detail = cleanDetailChanges(cleaned.changes);
      if (!detail.ok) throw new ApiError(400, { error: "bad_request", detail: detail.message });
      plan = planUpdateAwbDetails(lines, index, detail.changes);
      if (!plan.ok) {
        if (!(plan.message === "Nothing changed." && cleaned.notes !== undefined)) {
          throw new ApiError(409, { error: "conflict", detail: plan.message });
        }
        plan = null;
      }
      if (plan) {
        const line = lines[index];
        if (line.status === "completed" && line.tripLogId && (plan.kgDelta !== 0 || plan.uldDelta !== 0)) {
          const tripRef = ctx.db.collection("trips").doc(line.tripLogId);
          const tripSnap = await tx.get(tripRef);
          const follow = planTripLogFollow(tripSnap.exists ? tripSnap.data() : null, plan.kgDelta, plan.uldDelta);
          if (!follow.ok) throw new ApiError(409, { error: "conflict", detail: follow.message });
          if (follow.update) {
            tx.update(tripRef, follow.update);
            tripFollowed = true;
          }
        }
        nextLines = plan.awbLines;
      }
    }
    if (cleaned.notes !== undefined) {
      nextLines = nextLines.map((line, i) => (i === index ? w.applyLineNotes(line, cleaned.notes) : line));
    }
    const before = {
      awb: lines[index].awbNumber,
      pcs: lines[index].qtyPieces,
      kg: lines[index].kilograms,
      type: lines[index].type,
      notes: lines[index].notes || null,
    };
    tx.update(ref, { awbLines: nextLines, updatedAt: now });
    tx.set(auditRef, audit("update_awb_line", requestId, before, { index, ...cleaned.changes, notes: cleaned.notes === undefined ? before.notes : cleaned.notes || null }, now));
    outcome = { data, lines: nextLines, plan, tripFollowed, index };
  });
  const after = { ...outcome.data, awbLines: outcome.lines };
  let quote = null;
  try {
    quote = await restampQuote(ctx.db, ref, after);
  } catch (err) {
    quote = null;
  }
  let payLocked = false;
  const edited = outcome.lines[index];
  if (outcome.plan && edited.assignedDriverId) {
    try {
      const payRef = ctx.db.collection("awbPay").doc(payDocId(requestId, index));
      const payDoc = await payRef.get();
      if (payDoc.exists && payDoc.data().locked === true) payLocked = true;
      else await writeSnapshot(ctx.db, requestId, index, edited.assignedDriverId, after, edited);
    } catch (err) {
      payLocked = false;
    }
  }
  return {
    ok: true,
    id: requestId,
    index,
    customer_notified: false,
    trip_log_updated: outcome.tripFollowed,
    pay_locked: payLocked,
    quote_status: quote ? quote.quoteStatus : null,
    request: w.publicRequest(requestId, after),
  };
}

async function removeLine(ctx, requestId, index) {
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  let removedAwb = "";
  await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = requireRequest(snap);
    const lines = data.awbLines || [];
    if (lines.length <= 1) {
      throw new ApiError(409, {
        error: "last_line",
        detail: "A trip request needs at least one AWB. Cancel the trip request instead.",
      });
    }
    const removed = applyRemoveLine(lines, index);
    if (!removed.ok) throw new ApiError(409, { error: "conflict", detail: removed.message });
    const payRefs = [];
    for (const collection of ["awbPay", "awbPayOverrides"]) {
      for (let i = index; i < lines.length; i++) {
        payRefs.push({ collection, index: i, ref: ctx.db.collection(collection).doc(payDocId(requestId, i)) });
      }
    }
    const paySnaps = await Promise.all(payRefs.map((entry) => tx.get(entry.ref)));
    removedAwb = lines[index].awbNumber;
    tx.update(ref, {
      awbLines: removed.awbLines,
      status: removed.status,
      assignedDriverIds: removed.assignedDriverIds,
      assignedDriverNames: removed.assignedDriverNames,
      awbKeys: w.awbKeysFromLines(removed.status, removed.awbLines),
      updatedAt: now,
    });
    payRefs.forEach((entry, i) => {
      if (paySnaps[i].exists) tx.delete(entry.ref);
    });
    payRefs.forEach((entry, i) => {
      if (entry.index > index && paySnaps[i].exists) {
        tx.set(ctx.db.collection(entry.collection).doc(payDocId(requestId, entry.index - 1)), {
          ...paySnaps[i].data(),
          awbIndex: entry.index - 1,
        });
      }
    });
    tx.set(auditRef, audit("remove_awb_line", requestId, { index, awb: removedAwb, count: lines.length }, { count: removed.awbLines.length }, now));
  });
  const saved = await ref.get();
  return {
    ok: true,
    id: requestId,
    removed_awb: removedAwb,
    customer_notified: false,
    request: w.publicRequest(requestId, saved.data()),
  };
}

async function assignDriver(ctx, requestId, index, body) {
  const cleaned = reject(w.cleanAssignBody(body));
  const driver = cleaned.driverId ? await loadDriver(ctx.db, cleaned.driverId) : null;
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  let outcome;
  await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = requireRequest(snap);
    const lines = data.awbLines || [];
    const line = lines[index];
    if (!line) throw new ApiError(404, { error: "not_found", detail: "That AWB isn't on this trip request." });
    if (line.status === "completed") {
      if (!driver) {
        throw new ApiError(409, { error: "driver_required", detail: "A completed AWB can't be left without a driver. Pick the right driver." });
      }
      const plan = planReassignCompleted(lines, index, driver.id, driver.name);
      if (!plan.ok) throw new ApiError(409, { error: "conflict", detail: plan.message });
      let tripUpdate = null;
      if (plan.tripLogId) {
        const tripRef = ctx.db.collection("trips").doc(plan.tripLogId);
        const tripSnap = await tx.get(tripRef);
        const tripPlan = planReassignTripLog(tripSnap.exists ? tripSnap.data() : null, driver);
        if (!tripPlan.ok) throw new ApiError(409, { error: "conflict", detail: tripPlan.message });
        if (tripPlan.update) {
          tripUpdate = {
            ref: tripRef,
            body: {
              ...tripPlan.update,
              driverChanges: ctx.fieldValue.arrayUnion({ at: now, by: w.ACTOR, from: plan.fromDriverName, to: driver.name }),
            },
          };
        }
      }
      const updates = {
        awbLines: plan.awbLines,
        assignedDriverIds: plan.assignedDriverIds,
        assignedDriverNames: plan.assignedDriverNames,
        updatedAt: now,
      };
      if (plan.fromDriverId && !driverStillOnTrip(plan.awbLines, plan.fromDriverId)) {
        updates[`driverLocations.${plan.fromDriverId}`] = ctx.fieldValue.delete();
      }
      tx.update(ref, updates);
      if (tripUpdate) tx.update(tripUpdate.ref, tripUpdate.body);
      tx.set(
        auditRef,
        audit("assign_driver", requestId, { index, driverId: line.assignedDriverId, status: line.status }, { driverId: driver.id, completed: true, moved: plan.indexes }, now)
      );
      outcome = { kind: "completed", plan, data };
      return;
    }
    const assigned = applyAssignment(lines, index, driver ? driver.id : null, driver ? driver.name : null);
    const updates = {
      awbLines: assigned.awbLines,
      status: assigned.status,
      assignedDriverIds: assigned.assignedDriverIds,
      assignedDriverNames: assigned.assignedDriverNames,
      updatedAt: now,
    };
    const previous = assigned.previousDriverId;
    if (
      previous &&
      previous !== (driver ? driver.id : null) &&
      !assigned.awbLines.some((l) => l.assignedDriverId === previous && (l.status === "in_progress" || l.status === "picked_up"))
    ) {
      updates[`driverLocations.${previous}`] = ctx.fieldValue.delete();
    }
    tx.update(ref, updates);
    const gained = driversGainingAwbLines(lines, assigned.awbLines);
    tx.set(
      auditRef,
      audit("assign_driver", requestId, { index, driverId: line.assignedDriverId, status: line.status }, { driverId: driver ? driver.id : null, status: assigned.awbLines[index].status }, now)
    );
    outcome = { kind: "open", assigned, gained, data, clearedLocation: !!updates[`driverLocations.${previous}`] };
  });
  if (outcome.kind === "completed") {
    let adjustmentsCleared = 0;
    try {
      adjustmentsCleared = await moveLockedPay(
        ctx.db,
        requestId,
        outcome.plan.indexes,
        { ...outcome.data, awbLines: outcome.plan.awbLines },
        driver.id
      );
    } catch (err) {
      adjustmentsCleared = 0;
    }
    const saved = { ...outcome.data, awbLines: outcome.plan.awbLines, ...outcome.plan };
    return {
      ok: true,
      id: requestId,
      index,
      customer_notified: false,
      driver_push: false,
      side_effects: ["trip_log_moved", "pay_record_moved"],
      adjustments_cleared: adjustmentsCleared,
      request: w.publicRequest(requestId, saved),
    };
  }
  const saved = {
    ...outcome.data,
    awbLines: outcome.assigned.awbLines,
    status: outcome.assigned.status,
    assignedDriverIds: outcome.assigned.assignedDriverIds,
    assignedDriverNames: outcome.assigned.assignedDriverNames,
  };
  return {
    ok: true,
    id: requestId,
    index,
    customer_notified: false,
    driver_push: outcome.gained.length > 0,
    location_cleared: outcome.clearedLocation,
    triggers: outcome.gained.length ? ["onTripRequestAssigned", "onTripRequestDriverPay"] : [],
    request: w.publicRequest(requestId, saved),
  };
}

async function setCargo(ctx, requestId, index, body) {
  const cleaned = reject(w.cleanCargoBody(body));
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  let outcome;
  await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = requireRequest(snap);
    const lines = data.awbLines || [];
    const line = lines[index];
    if (!line) throw new ApiError(404, { error: "not_found", detail: "That AWB isn't on this trip request." });
    const key = awbKey(line.awbNumber);
    const current = data.cargoStatus && data.cargoStatus[key] ? data.cargoStatus[key].status : "";
    const move = w.cargoMoveAllowed(current, cleaned.status, cleaned.rejectBackward);
    if (!move.ok) throw reject(move);
    if (!move.changed) {
      outcome = { changed: false, data };
      return;
    }
    const value = { status: cleaned.status, updatedAt: now, byName: w.ACTOR };
    const after = { ...data, cargoStatus: { ...(data.cargoStatus || {}), [key]: value }, updatedAt: now };
    tx.update(ref, { [`cargoStatus.${key}`]: value, updatedAt: now });
    tx.set(auditRef, audit("set_cargo_status", requestId, { awb: line.awbNumber, status: current || null }, { awb: line.awbNumber, status: cleaned.status }, now));
    outcome = { changed: true, data: after, notices: readyForPickupNotices(data, after) };
  });
  if (!outcome.changed) {
    return { ok: true, changed: false, customer_notified: false, request: w.publicRequest(requestId, outcome.data) };
  }
  return {
    ok: true,
    changed: true,
    id: requestId,
    customer_notified: false,
    driver_push: outcome.notices.length > 0,
    triggers: outcome.notices.length ? ["onCargoReadyForPickup"] : [],
    request: w.publicRequest(requestId, outcome.data),
  };
}

async function uploadDocument(ctx, requestId, index, slot, req) {
  const spec = w.DOC_SLOTS[slot];
  if (!spec) throw new ApiError(400, { error: "bad_request", detail: "slot must be awb, do, or loa." });
  let replace = false;
  let filename = "document.pdf";
  let buffer = null;
  let kind = "";
  if (contentType(req).includes("multipart/form-data")) {
    const parsed = reject(w.parseMultipart(req.rawBody || req.body, contentType(req)));
    replace = parsed.replace;
    filename = parsed.filename;
    buffer = parsed.buffer;
    if (buffer.length > w.MAX_DOC_BYTES) {
      throw new ApiError(413, { error: "payload_too_large", detail: "The file is larger than 6 MB." });
    }
    kind = require("./guiasIntake").sniffFile(buffer);
    if (!kind) throw new ApiError(415, { error: "unsupported_file", detail: "Only PDF, JPG, and PNG files can be stored in an AWB slot." });
  } else {
    const meta = reject(w.cleanUploadMeta(assertJson(readJsonBody(req))));
    const decoded = reject(w.decodeUpload(meta));
    replace = meta.replace;
    filename = meta.filename;
    buffer = decoded.buffer;
    kind = decoded.kind;
  }
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const pre = await ref.get();
  const preData = requireRequest(pre);
  const preLine = (preData.awbLines || [])[index];
  if (!preLine) throw new ApiError(404, { error: "not_found", detail: "That AWB isn't on this trip request." });
  if (w.slotFilled(preLine, slot) && !replace) {
    throw new ApiError(409, {
      error: "slot_filled",
      detail: `The ${spec.label} slot already has a file. Pass replace: true to swap it.`,
    });
  }
  const now = ctx.now();
  const token = crypto.randomUUID();
  const path = w.storagePath(preData.customerId, requestId, slot, index, now, filename);
  const file = ctx.bucket.file(path);
  await file.save(buffer, {
    metadata: {
      contentType: w.contentTypeFor(kind),
      metadata: { firebaseStorageDownloadTokens: token },
    },
  });
  const url = w.storageUrl(ctx.bucket.name, path, token);
  const stored = { url, name: filename.slice(0, 200) };
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  try {
    await ctx.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = requireRequest(snap);
      const lines = data.awbLines || [];
      if (!lines[index]) throw new ApiError(404, { error: "not_found", detail: "That AWB isn't on this trip request." });
      if (w.slotFilled(lines[index], slot) && !replace) {
        throw new ApiError(409, {
          error: "slot_filled",
          detail: `The ${spec.label} slot already has a file. Pass replace: true to swap it.`,
        });
      }
      const beforeName = lines[index][spec.field] && lines[index][spec.field].name ? lines[index][spec.field].name : null;
      const awbLines = lines.map((line, i) => (i === index ? { ...line, [spec.field]: stored } : line));
      tx.update(ref, { awbLines, updatedAt: now });
      tx.set(auditRef, audit("upload_document", requestId, { index, slot, name: beforeName }, { index, slot, name: stored.name, path, replaced: replace }, now));
    });
  } catch (err) {
    if (typeof file.delete === "function") {
      try {
        await file.delete();
      } catch (ignore) {
        /* the slot was not linked */
      }
    }
    throw err;
  }
  const saved = await ref.get();
  return {
    ok: true,
    id: requestId,
    index,
    slot,
    replaced: replace,
    customer_notified: false,
    document: { filled: true, name: stored.name },
    request: w.publicRequest(requestId, saved.data()),
  };
}

async function patchRequest(ctx, requestId, body) {
  const cleaned = reject(w.cleanHeaderPatch(body));
  const now = ctx.now();
  const ref = ctx.db.collection("tripRequests").doc(requestId);
  const auditRef = ctx.db.collection("apiAuditLog").doc();
  let places = [];
  let changedHeader = false;
  await ctx.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = requireRequest(snap);
    const next = { ...data, ...cleaned.patch };
    if (cleaned.header) {
      const checked = validateTripDetails({
        tripDate: next.tripDate,
        pickupTime: next.pickupTime,
        from: next.from,
        to: next.to,
      });
      if (!checked.ok) throw new ApiError(400, { error: "bad_request", detail: checked.message });
    }
    const before = {};
    for (const key of Object.keys(cleaned.patch)) before[key] = data[key] == null ? null : data[key];
    const same = Object.keys(cleaned.patch).every((key) => before[key] === cleaned.patch[key]);
    if (same) {
      throw new ApiError(400, { error: "bad_request", detail: "Nothing was changed." });
    }
    const updates = { ...cleaned.patch, updatedAt: now };
    const headerDiff = diffTripDetails(data, {
      tripDate: next.tripDate,
      pickupTime: next.pickupTime,
      from: next.from,
      to: next.to,
    });
    if (headerDiff.length) {
      changedHeader = true;
      updates.adminEdits = ctx.fieldValue.arrayUnion({ at: now, by: w.ACTOR, changes: headerDiff });
    }
    tx.update(ref, updates);
    tx.set(auditRef, audit(changedHeader ? "edit_header" : "edit_request", requestId, before, cleaned.patch, now));
  });
  if (cleaned.patch.from || cleaned.patch.to) {
    places = await saveNewPlaces(ctx.db, [cleaned.patch.from, cleaned.patch.to].filter(Boolean), now);
  }
  const saved = await ref.get();
  return {
    ok: true,
    id: requestId,
    customer_notified: false,
    places_saved: places,
    triggers: cleaned.patch.from || cleaned.patch.to ? ["onTripRequestDriverPay"] : [],
    request: w.publicRequest(requestId, saved.data()),
  };
}

async function readRequest(ctx, requestId) {
  const snap = await ctx.db.collection("tripRequests").doc(requestId).get();
  if (!snap.exists) throw new ApiError(404, { error: "not_found", detail: "Trip request not found." });
  return { ok: true, request: w.publicRequest(snap.id, snap.data()) };
}

async function findRequests(ctx, query) {
  const awb = singleParam(query, "awb");
  const date = singleParam(query, "date");
  if (!awb && !date) throw new ApiError(400, { error: "bad_request", detail: "Pass awb, date, or both." });
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, { error: "bad_request", detail: "date must be YYYY-MM-DD." });
  }
  let docs = [];
  if (awb) {
    const key = awbKey(awb);
    if (!key) throw new ApiError(400, { error: "bad_request", detail: "awb is empty." });
    const snap = await ctx.db.collection("tripRequests").where("awbKeys", "array-contains", key).get();
    docs = snap.docs;
  } else {
    const snap = await ctx.db.collection("tripRequests").where("tripDate", "==", date).get();
    docs = snap.docs;
  }
  const rows = [];
  for (const doc of docs) {
    const data = doc.data() || {};
    if (data.status === "cancelled") continue;
    if (date && data.tripDate !== date) continue;
    rows.push(w.publicRequestSummary(doc.id, data));
    if (rows.length >= 50) break;
  }
  return { ok: true, count: rows.length, requests: rows };
}

function personView(doc, role) {
  const data = doc.data() || {};
  if (data.role !== role) return null;
  const view = {
    id: doc.id,
    name: String(data.name || ""),
    email: String(data.email || ""),
    active: data.active !== false,
  };
  if (role === "driver") view.on_duty = data.onDuty === true;
  if (role === "customer") {
    view.bill_type = data.billType || null;
    view.bill_rate = typeof data.billRate === "number" ? data.billRate : null;
  }
  return view;
}

async function listPeople(ctx, role, query) {
  const q = singleParam(query, "q").toLowerCase();
  const snap = await ctx.db.collection("users").where("role", "==", role).get();
  let rows = snap.docs.map((doc) => personView(doc, role)).filter(Boolean);
  if (role === "driver") rows = rows.filter((row) => row.active);
  if (q) {
    rows = rows.filter((row) => row.id === q || row.name.toLowerCase().includes(q) || row.email.toLowerCase().includes(q));
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, count: Math.min(rows.length, 50), [role === "driver" ? "drivers" : "customers"]: rows.slice(0, 50) };
}

async function listPlaces(ctx, query) {
  const q = singleParam(query, "q").toLowerCase();
  const snap = await ctx.db.collection("places").get();
  const seen = new Set(w.BUILTIN_PLACES.map((name) => w.placeKey(name)));
  const rows = w.BUILTIN_PLACES.map((name) => ({ name, kind: "built_in" }));
  for (const doc of snap.docs) {
    const name = String((doc.data() || {}).name || "");
    const key = w.placeKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({ name, kind: "saved" });
  }
  const filtered = q ? rows.filter((row) => row.name.toLowerCase().includes(q)) : rows;
  filtered.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, count: Math.min(filtered.length, 50), places: filtered.slice(0, 50) };
}

function matchRoute(path) {
  if (path === "/" || path === "") return { name: "root" };
  if (path === "/health") return { name: "health" };
  if (path === "/openapi.json") return { name: "openapi" };
  if (path === "/places") return { name: "places" };
  if (path === "/customers") return { name: "customers" };
  if (path === "/drivers") return { name: "drivers" };
  if (path === "/requests") return { name: "requests" };
  let match = /^\/requests\/([^/]+)$/.exec(path);
  if (match) return { name: "request", id: decodeURIComponent(match[1]) };
  match = /^\/requests\/([^/]+)\/lines$/.exec(path);
  if (match) return { name: "lines", id: decodeURIComponent(match[1]) };
  match = /^\/requests\/([^/]+)\/lines\/(\d+)$/.exec(path);
  if (match) return { name: "line", id: decodeURIComponent(match[1]), index: lineIndex(match[2]) };
  match = /^\/requests\/([^/]+)\/lines\/(\d+)\/driver$/.exec(path);
  if (match) return { name: "driver", id: decodeURIComponent(match[1]), index: lineIndex(match[2]) };
  match = /^\/requests\/([^/]+)\/lines\/(\d+)\/cargo-status$/.exec(path);
  if (match) return { name: "cargo", id: decodeURIComponent(match[1]), index: lineIndex(match[2]) };
  match = /^\/requests\/([^/]+)\/lines\/(\d+)\/documents\/([^/]+)$/.exec(path);
  if (match) {
    return { name: "document", id: decodeURIComponent(match[1]), index: lineIndex(match[2]), slot: normalizeSlot(match[3]) };
  }
  if (/\/cancel$/.test(path) || /\/delete$/.test(path)) return { name: "forbidden_delete" };
  return null;
}

function openApiDocument() {
  const bearer = [{ bearer: [] }];
  const err = { description: "JSON error: { error, detail }" };
  return {
    openapi: "3.0.3",
    info: {
      title: "ACK Freight dispatch write API",
      version: "1.0.0",
      description:
        "Creates and maintains trucking dispatch requests for ack-freight. Records match the Create Trip Request screen. " +
        "Auth is Authorization: Bearer with the ACK_DISPATCH_WRITE_API_KEY secret. " +
        "This API never emails or notifies the customer. Save and notify is not implemented. " +
        "Assigning a driver writes the same fields as the dispatch screen; the existing onTripRequestAssigned trigger sends the driver push. " +
        "Setting cargo status to ready_for_pickup lets onCargoReadyForPickup push the assigned driver. " +
        "An AWB cannot be on two open requests. A request holds at most 10 AWBs. The last AWB cannot be removed. " +
        "Cargo status does not move backward unless reject_backward is false, and it cannot be cleared.",
    },
    servers: [{ url: "https://us-central1-ack-freight.cloudfunctions.net/dispatchApi" }],
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "Value of ACK_DISPATCH_WRITE_API_KEY." },
      },
    },
    paths: {
      "/health": { get: { summary: "Liveness. No key.", responses: { 200: { description: "ok, configured, customer_notify false" } } } },
      "/openapi.json": { get: { summary: "This document. No key.", responses: { 200: { description: "OpenAPI 3" } } } },
      "/places": { get: { security: bearer, summary: "Built-in airlines and saved places", parameters: [{ name: "q", in: "query", schema: { type: "string" } }], responses: { 200: { description: "places[]" }, 401: err } } },
      "/customers": { get: { security: bearer, summary: "Customers (no push tokens)", parameters: [{ name: "q", in: "query", schema: { type: "string" } }], responses: { 200: { description: "customers[]" } } } },
      "/drivers": { get: { security: bearer, summary: "Active drivers (no push tokens)", parameters: [{ name: "q", in: "query", schema: { type: "string" } }], responses: { 200: { description: "drivers[]" } } } },
      "/requests": {
        get: {
          security: bearer,
          summary: "Find requests by AWB and/or trip date",
          parameters: [
            { name: "awb", in: "query", schema: { type: "string" } },
            { name: "date", in: "query", schema: { type: "string" }, description: "YYYY-MM-DD tripDate" },
          ],
          responses: { 200: { description: "requests[]" } },
        },
        post: {
          security: bearer,
          summary: "Create a trip request",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                example: {
                  customer_id: "customerUid",
                  trip_date: "2026-12-18",
                  pickup_time: "09:30",
                  from: "Atlas Air",
                  to: "123 Warehouse Rd",
                  person_requesting: "Andres",
                  notes: "Call on arrival",
                  awb_lines: [{ awb: "729-95818844", type: "PMC", pcs: 2, kg: 450, notes: "Do not stack" }],
                },
              },
            },
          },
          responses: { 200: { description: "Created request" }, 409: { description: "awb_in_use" } },
        },
      },
      "/requests/{id}": {
        get: { security: bearer, summary: "Read a request, its lines, drivers, cargo status, and filled slots", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "request" }, 404: err } },
        patch: {
          security: bearer,
          summary: "Edit notes or the requester. Date, time, From, and To need allow_header_edit true. The customer is not emailed.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { content: { "application/json": { example: { allow_header_edit: true, trip_date: "2026-12-19", pickup_time: "14:00" } } } },
          responses: { 200: { description: "Updated. customer_notified is false" }, 400: { description: "header_edit_forbidden or customer_notify_forbidden" } },
        },
        delete: { security: bearer, summary: "Not available", responses: { 405: { description: "request_delete_forbidden" } } },
      },
      "/requests/{id}/lines": {
        post: {
          security: bearer,
          summary: "Add one AWB line. Refused at 10, or if the AWB is already on a request.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { content: { "application/json": { example: { awb: "176-12345675", type: "Loose", pcs: 4, kg: 80 } } } },
          responses: { 200: { description: "Line added" }, 400: { description: "awb_limit" }, 409: { description: "awb_in_use" } },
        },
      },
      "/requests/{id}/lines/{index}": {
        patch: {
          security: bearer,
          summary: "Update pcs, kg, type, or notes on one line",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "index", in: "path", required: true, schema: { type: "integer" } },
          ],
          requestBody: { content: { "application/json": { example: { pcs: 3, kg: 500, type: "PMC", notes: "Net weight" } } } },
          responses: { 200: { description: "Updated" } },
        },
        delete: { security: bearer, summary: "Remove one AWB line. The last line is refused.", responses: { 200: { description: "Removed" }, 409: { description: "last_line" } } },
      },
      "/requests/{id}/lines/{index}/driver": {
        post: {
          security: bearer,
          summary: "Assign or clear the driver. Same Firestore write as the dispatch picker, so the driver-assignment trigger sends the push.",
          requestBody: { content: { "application/json": { example: { driver_id: "driverUid" } } } },
          responses: { 200: { description: "driver_push true when this driver newly gained the AWB" } },
        },
      },
      "/requests/{id}/lines/{index}/cargo-status": {
        post: {
          security: bearer,
          summary: "Set Departed, In route, Arrived, or Ready for pick up. Backward moves are refused unless reject_backward is false. There is no clear.",
          requestBody: { content: { "application/json": { example: { status: "ready_for_pickup" } } } },
          responses: { 200: { description: "Status saved" }, 409: { description: "backward_status" } },
        },
      },
      "/requests/{id}/lines/{index}/documents/{slot}": {
        post: {
          security: bearer,
          summary: "Upload a PDF, JPG, or PNG into awb, do (Delivery Order/Ticket), or loa (Letter of Authorization). replace true swaps a filled slot.",
          parameters: [{ name: "slot", in: "path", required: true, schema: { type: "string", enum: ["awb", "do", "loa"] } }],
          requestBody: {
            content: {
              "application/json": { example: { filename: "awb.pdf", content_base64: "JVBERi0=", replace: false } },
              "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" }, replace: { type: "string" }, filename: { type: "string" } } } },
            },
          },
          responses: { 200: { description: "Slot filled" }, 409: { description: "slot_filled" } },
        },
      },
    },
  };
}

async function dispatch(ctx, route, req) {
  const method = String((req && req.method) || "GET").toUpperCase();
  const query = queryMap(req);
  if (route.name === "places" && method === "GET") return listPlaces(ctx, query);
  if (route.name === "customers" && method === "GET") return listPeople(ctx, "customer", query);
  if (route.name === "drivers" && method === "GET") return listPeople(ctx, "driver", query);
  if (route.name === "requests" && method === "GET") return findRequests(ctx, query);
  if (route.name === "requests" && method === "POST") return createRequest(ctx, assertJson(readJsonBody(req)));
  if (route.name === "request" && method === "GET") return readRequest(ctx, route.id);
  if (route.name === "request" && method === "PATCH") return patchRequest(ctx, route.id, assertJson(readJsonBody(req)));
  if (route.name === "request" && method === "DELETE") {
    throw new ApiError(405, { error: "request_delete_forbidden", detail: "Deleting or cancelling a trip request is not available on this API." });
  }
  if (route.name === "lines" && method === "POST") return addLine(ctx, route.id, assertJson(readJsonBody(req)));
  if (route.name === "line" && method === "PATCH") return updateLine(ctx, route.id, route.index, assertJson(readJsonBody(req)));
  if (route.name === "line" && method === "DELETE") return removeLine(ctx, route.id, route.index);
  if (route.name === "driver" && method === "POST") return assignDriver(ctx, route.id, route.index, assertJson(readJsonBody(req)));
  if (route.name === "cargo" && method === "POST") return setCargo(ctx, route.id, route.index, assertJson(readJsonBody(req)));
  if (route.name === "document" && method === "POST") {
    if (!route.slot) throw new ApiError(400, { error: "bad_request", detail: "slot must be awb, do, or loa." });
    return uploadDocument(ctx, route.id, route.index, route.slot, req);
  }
  if (route.name === "forbidden_delete") {
    throw new ApiError(405, { error: "request_delete_forbidden", detail: "Deleting or cancelling a trip request is not available on this API." });
  }
  throw new ApiError(405, { error: "method_not_allowed", detail: `${method} is not available on this path.` });
}

async function handle(req, res, ctx) {
  const method = String((req && req.method) || "GET").toUpperCase();
  const route = matchRoute(requestPath(req));
  let apiKey = "";
  try {
    apiKey = String((ctx.getApiKey && ctx.getApiKey()) || "");
  } catch (err) {
    apiKey = "";
  }
  const configured = apiKey.length > 0;
  if (method === "GET" && route && route.name === "health") {
    return send(res, 200, { ok: true, service: "ack-dispatch-write-api", configured, customer_notify: false });
  }
  if (method === "GET" && route && route.name === "openapi") return send(res, 200, openApiDocument());
  if (!route) return send(res, 404, { error: "not_found", detail: "No such path." });
  if (!configured) return send(res, 503, { error: "api_not_configured", detail: "ACK_DISPATCH_WRITE_API_KEY is not set." });
  if (!keysMatch(bearer(req), apiKey)) {
    return send(res, 401, { error: "unauthorized", detail: "Missing or wrong API key." }, { "WWW-Authenticate": "Bearer" });
  }
  const result = await dispatch(ctx, route, req);
  return send(res, 200, result);
}

function createDispatchApi(options) {
  const ctx = {
    db: options && options.db,
    bucket: options && options.bucket,
    getApiKey: options && options.getApiKey,
    now: (options && options.now) || (() => Date.now()),
    fieldValue: options && options.fieldValue,
  };
  return async function dispatchApi(req, res) {
    try {
      await handle(req, res, ctx);
    } catch (err) {
      if (err instanceof ApiError) return send(res, err.status, err.body);
      console.error("dispatchApi failed", err && err.message ? err.message : "error");
      send(res, 500, { error: "internal", detail: "Couldn't complete that request." });
    }
  };
}

function dispatchApiHandler(req, res) {
  const admin = require("firebase-admin");
  return createDispatchApi({
    db: admin.firestore(),
    bucket: admin.storage().bucket(),
    fieldValue: admin.firestore.FieldValue,
    getApiKey: () => {
      try {
        return DISPATCH_WRITE_API_KEY.value() || "";
      } catch (err) {
        return "";
      }
    },
  })(req, res);
}

module.exports = {
  DISPATCH_WRITE_API_KEY,
  createDispatchApi,
  dispatchApiHandler,
  ApiError,
};
