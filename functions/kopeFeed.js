// Kope tablero → ACK Freight pickup requests.
//
// Pure helpers (no Firebase) so the mapping and dedupe can be unit tested.
// The scheduled function in kopeSync.js fetches the feed and writes whatever
// planKopeSync returns.
//
// Billing client for every imported trip is KOPE LOGISTICS. The feed's `client`
// (IVI Logistics, Temu, …) is Kope's end customer and is stored on the line,
// never used as the billed account.

const crypto = require("crypto");
const { awbKey } = require("./awbLogic");
const { normalizeName } = require("./guiasIntake");

const BILLING_CLIENT_NAME = "KOPE LOGISTICS";
const FEED_URL = "https://kope-tablero-565jb2vijq-ue.a.run.app/api/v1/inbound-awbs";
const FEED_STATUSES = ["arriving", "arrived", "picked_up", "at_kope"];
const KNOWN_STATUSES = new Set([...FEED_STATUSES, "delivered"]);
const TIME_ZONE = "America/New_York";
const SOURCE = "kope-feed";
const MAX_LINES = 10;
const MIN_AWB_KEY = 8;

function clean(value, max) {
  return String(value == null ? "" : value)
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max);
}

function num(value, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, Math.round(n * 1000) / 1000);
}

function sameNumber(a, b) {
  return Math.abs(num(a, 1000000) - num(b, 1000000)) < 0.001;
}

function flag(value) {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

function zonedParts(iso, timeZone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  if (!parts.year || !parts.month || !parts.day || parts.hour == null || !parts.minute) return null;
  return {
    tripDate: `${parts.year}-${parts.month}-${parts.day}`,
    pickupTime: `${String(parts.hour).padStart(2, "0")}:${parts.minute}`,
  };
}

function scheduleOf(item, now, timeZone) {
  const instant = item.arrivedAt || item.eta;
  const zoned = instant ? zonedParts(instant, timeZone) : null;
  if (zoned) return zoned;
  const fallback = zonedParts(new Date(now).toISOString(), timeZone);
  return { tripDate: fallback ? fallback.tripDate : "1970-01-01", pickupTime: "08:00" };
}

function pickupFrom(item) {
  if (item.pickupLocation) return item.pickupLocation;
  if (item.airlineName) return item.airlineName;
  if (item.airlinePrefix) return `Airline ${item.airlinePrefix}`;
  return "Airline";
}

function groupKeyFor(from, tripDate) {
  return `${normalizeName(from) || "airline"}|${tripDate}`;
}

/**
 * Create a pickup only while the freight still needs a truck.
 * `at_kope`, `picked_up`, and `delivered` are already past the airline warehouse,
 * so they are not turned into a new Requested trip (that would send a driver
 * after freight that is already at Kope). `pickup_needed: true` overrides that
 * for anything except delivered. Arriving / arrived are imported when the flag
 * is missing or true.
 */
function needsPickup(item) {
  if (!item || item.status === "delivered") return false;
  if (item.pickupNeeded === true) return true;
  if (item.pickupNeeded === false) return false;
  return item.status === "arriving" || item.status === "arrived";
}

function fallbackVersion(fields) {
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16);
}

/** { ok: true, item } or { ok: false, reason }. */
function parseFeedItem(raw, now = Date.now(), timeZone = TIME_ZONE) {
  const src = raw && typeof raw === "object" ? raw : null;
  if (!src) return { ok: false, reason: "invalid" };
  const awbNumber = clean(src.awb, 40);
  const key = awbKey(awbNumber);
  if (key.length < MIN_AWB_KEY) return { ok: false, reason: "invalid" };
  const airline = src.airline && typeof src.airline === "object" ? src.airline : {};
  const status = KNOWN_STATUSES.has(String(src.status || "").trim().toLowerCase())
    ? String(src.status).trim().toLowerCase()
    : "";
  const item = {
    feedId: clean(src.id, 40) || key,
    awbNumber,
    awbKey: key,
    version: clean(src.version, 80),
    endCustomer: clean(src.client, 120),
    airlineName: clean(airline.name, 120),
    airlinePrefix: clean(airline.prefix, 8),
    pickupLocation: clean(src.pickup_location, 200),
    origin: clean(src.origin, 16),
    flight: clean(src.flight, 20),
    eta: clean(src.eta, 40),
    arrivedAt: clean(src.arrived_at, 40),
    pieces: Math.round(num(src.pieces, 9999)),
    kilograms: num(src.chargeable_kg, 1000000),
    status,
    pickupNeeded: flag(src.pickup_needed),
  };
  if (!item.version) {
    item.version = fallbackVersion([
      item.pieces,
      item.kilograms,
      item.eta,
      item.arrivedAt,
      item.status,
      item.pickupNeeded,
    ]);
  }
  item.from = pickupFrom(item);
  item.schedule = scheduleOf(item, now, timeZone);
  item.groupKey = groupKeyFor(item.from, item.schedule.tripDate);
  return { ok: true, item };
}

/** Fields the sample AWB must map to. No rates. */
function mapFeedItem(item) {
  return {
    id: item.feedId,
    awb: item.awbNumber,
    awbKey: item.awbKey,
    version: item.version,
    billingClient: BILLING_CLIENT_NAME,
    endCustomer: item.endCustomer,
    from: item.from,
    to: BILLING_CLIENT_NAME,
    pieces: item.pieces,
    kilograms: item.kilograms,
    type: "Loose",
    tripDate: item.schedule.tripDate,
    pickupTime: item.schedule.pickupTime,
    flight: item.flight,
    origin: item.origin,
    status: item.status,
    needsPickup: needsPickup(item),
    groupKey: item.groupKey,
  };
}

function blankLine(item) {
  return {
    awbNumber: item.awbNumber,
    qtyPieces: item.pieces,
    type: "Loose",
    kilograms: item.kilograms,
    lengthIn: null,
    widthIn: null,
    heightIn: null,
    hazmat: false,
    unNumber: null,
    hazmatClass: null,
    awbFile: null,
    loaFile: null,
    doFile: null,
    assignedDriverId: null,
    assignedDriverName: null,
    status: "submitted",
    priority: "Normal",
  };
}

function notesFor(markers) {
  const customers = [];
  const flights = [];
  const origins = [];
  const seenC = new Set();
  const seenF = new Set();
  const seenO = new Set();
  for (const m of markers) {
    if (m.endCustomer && !seenC.has(m.endCustomer)) {
      seenC.add(m.endCustomer);
      customers.push(m.endCustomer);
    }
    const flight = [m.airlineName, m.flight].filter(Boolean).join(" ");
    if (flight && !seenF.has(flight)) {
      seenF.add(flight);
      flights.push(flight);
    }
    if (m.origin && !seenO.has(m.origin)) {
      seenO.add(m.origin);
      origins.push(m.origin);
    }
  }
  const parts = ["Kope inbound"];
  if (customers.length) parts.push(customers.join(", "));
  if (flights.length) parts.push(flights.join(", "));
  if (origins.length) parts.push(`origin ${origins.join(", ")}`);
  return parts.join(" · ").slice(0, 2000);
}

function lineKeys(req) {
  const keys = [];
  const seen = new Set();
  for (const line of (req && req.awbLines) || []) {
    const key = awbKey(line.awbNumber);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

function lineFor(req, key) {
  return ((req && req.awbLines) || []).find((line) => awbKey(line.awbNumber) === key) || null;
}

/** Sync may still rewrite this request: nobody has assigned it or edited what we wrote. */
function requestIsUntouched(req, markersByKey) {
  if (!req || req.source !== SOURCE) return false;
  if (req.status !== "submitted") return false;
  const lines = req.awbLines || [];
  if (lines.length === 0) return false;
  if (lines.some((line) => line.status !== "submitted" || line.assignedDriverId)) return false;
  const group = req.kopeGroup || {};
  if (req.tripDate !== group.tripDate) return false;
  if ((req.pickupTime || "") !== (group.pickupTime || "")) return false;
  if (req.from !== group.from) return false;
  if (req.to !== group.to) return false;
  if ((req.notes || "") !== (group.notes || "")) return false;
  for (const line of lines) {
    const key = awbKey(line.awbNumber);
    const marker = markersByKey.get(key);
    if (!marker || marker.requestId !== req.id) return false;
    if (!sameNumber(line.qtyPieces, marker.pieces)) return false;
    if (!sameNumber(line.kilograms, marker.kilograms)) return false;
  }
  return true;
}

function earliestSchedule(markers) {
  const rows = markers.filter((m) => m.arrivalDate && m.arrivalTime);
  if (rows.length === 0) return null;
  rows.sort((a, b) => (a.arrivalDate + a.arrivalTime).localeCompare(b.arrivalDate + b.arrivalTime));
  return { tripDate: rows[0].arrivalDate, pickupTime: rows[0].arrivalTime };
}

function markerFromItem(item, requestId, now) {
  return {
    awbKey: item.awbKey,
    awbNumber: item.awbNumber,
    feedId: item.feedId,
    version: item.version,
    pieces: item.pieces,
    kilograms: item.kilograms,
    arrivalDate: item.schedule.tripDate,
    arrivalTime: item.schedule.pickupTime,
    endCustomer: item.endCustomer,
    airlineName: item.airlineName,
    flight: item.flight,
    origin: item.origin,
    feedStatus: item.status,
    eta: item.eta || null,
    arrivedAt: item.arrivedAt || null,
    requestId,
    updatedAt: now,
  };
}

function refreshRequestSchedule(req, markersByKey, now) {
  const mine = lineKeys(req)
    .map((key) => markersByKey.get(key))
    .filter(Boolean);
  const earliest = earliestSchedule(mine);
  if (!earliest) return;
  const notes = notesFor(mine);
  req.tripDate = earliest.tripDate;
  req.pickupTime = earliest.pickupTime;
  req.notes = notes;
  req.kopeGroup = {
    key: groupKeyFor(req.from, earliest.tripDate),
    tripDate: earliest.tripDate,
    pickupTime: earliest.pickupTime,
    from: req.from,
    to: req.to,
    notes,
  };
  req.kopeLines = kopeLinesMap(mine);
  req.updatedAt = now;
}

function applyItemOnto(req, item, markersByKey, now) {
  const key = item.awbKey;
  const existing = markersByKey.get(key);
  const marker = {
    ...(existing || {}),
    ...markerFromItem(item, req.id, now),
    createdAt: (existing && existing.createdAt) || now,
  };
  markersByKey.set(key, marker);
  const line = lineFor(req, key);
  if (line) {
    line.qtyPieces = item.pieces;
    line.kilograms = item.kilograms;
  } else {
    req.awbLines.push(blankLine(item));
  }
  refreshRequestSchedule(req, markersByKey, now);
}

function buildRequest(customer, items, id, now) {
  const markers = items.map((item) => markerFromItem(item, id, now));
  for (const marker of markers) marker.createdAt = now;
  const from = items[0].from;
  const req = {
    id,
    customerId: customer.id,
    customerName: customer.name || BILLING_CLIENT_NAME,
    customerEmail: customer.email || "",
    submittedAt: now,
    tripDate: items[0].schedule.tripDate,
    pickupTime: items[0].schedule.pickupTime,
    from,
    to: BILLING_CLIENT_NAME,
    personRequesting: "Kope feed",
    notes: "",
    awbLines: items.map(blankLine),
    importFeeFiles: [],
    assignedDriverIds: [],
    assignedDriverNames: [],
    status: "submitted",
    quotedAmount: null,
    quoteStatus: "no quote",
    quoteBasis: null,
    source: SOURCE,
    kopeGroup: {
      key: items[0].groupKey,
      tripDate: items[0].schedule.tripDate,
      pickupTime: items[0].schedule.pickupTime,
      from,
      to: BILLING_CLIENT_NAME,
      notes: "",
    },
    createdAt: now,
    updatedAt: now,
  };
  const markersByKey = new Map(markers.map((m) => [m.awbKey, m]));
  refreshRequestSchedule(req, markersByKey, now);
  req.awbKeys = lineKeys(req).slice().sort();
  return { request: req, markers: [...markersByKey.values()] };
}

function patchOf(req) {
  return {
    awbLines: req.awbLines,
    kopeGroup: req.kopeGroup,
    kopeLines: req.kopeLines || {},
    notes: req.notes || "",
    tripDate: req.tripDate,
    pickupTime: req.pickupTime || "",
    from: req.from,
    to: req.to,
    awbKeys: lineKeys(req).slice().sort(),
    updatedAt: req.updatedAt,
  };
}

/**
 * Decide what this feed page should do, given trip requests, Kope markers, and
 * AWB keys already on a driver trip log.
 *
 * Never deletes, never cancels, and never writes over a request a person has
 * assigned or edited. An AWB that is already on any non-cancelled request, on
 * a trip log, or in kopeAwbs is not created again.
 */
function planKopeSync({
  items,
  requests,
  markers,
  loggedAwbKeys,
  customer,
  now = Date.now(),
  timeZone = TIME_ZONE,
}) {
  const feed = Array.isArray(items) ? items : [];
  const state = new Map((requests || []).map((req) => [req.id, JSON.parse(JSON.stringify(req))]));
  const markersByKey = new Map(
    (markers || []).map((marker) => [marker.awbKey || marker.id, { ...marker, awbKey: marker.awbKey || marker.id }])
  );
  const logged = new Set((loggedAwbKeys || []).map((key) => awbKey(key)).filter(Boolean));
  const onRequest = new Map();
  for (const req of state.values()) {
    if (req.status === "cancelled") continue;
    for (const key of lineKeys(req)) {
      if (!onRequest.has(key)) onRequest.set(key, []);
      onRequest.get(key).push(req.id);
    }
  }
  const baseKeys = new Map();
  for (const req of state.values()) baseKeys.set(req.id, lineKeys(req).slice().sort().join(","));

  const reasons = {};
  const skipped = [];
  let skippedCount = 0;
  let created = 0;
  let updated = 0;
  let invalid = 0;
  const dirty = new Set();
  const dirtyMarkers = new Set();
  const touchStats = new Map();
  const seen = new Set();
  const queued = [];

  function note(id, field) {
    if (!touchStats.has(id)) touchStats.set(id, { updated: 0, created: 0 });
    touchStats.get(id)[field] += 1;
  }

  function skip(awb, reason) {
    skippedCount += 1;
    reasons[reason] = (reasons[reason] || 0) + 1;
    if (skipped.length < 30) skipped.push({ awb: awb || "", reason });
  }

  for (const raw of feed) {
    const parsed = parseFeedItem(raw, now, timeZone);
    if (!parsed.ok) {
      invalid += 1;
      skip("", "invalid");
      continue;
    }
    const item = parsed.item;
    if (seen.has(item.awbKey)) {
      skip(item.awbNumber, "duplicate_in_feed");
      continue;
    }
    seen.add(item.awbKey);

    const holders = onRequest.get(item.awbKey) || [];
    if (holders.length > 1) {
      skip(item.awbNumber, "ambiguous");
      continue;
    }
    if (holders.length === 1) {
      const req = state.get(holders[0]);
      const marker = markersByKey.get(item.awbKey);
      if (!marker || marker.requestId !== req.id) {
        skip(item.awbNumber, "already_on_request");
        continue;
      }
      if (marker.version === item.version) {
        skip(item.awbNumber, "unchanged");
        continue;
      }
      if (!requestIsUntouched(req, markersByKey)) {
        skip(item.awbNumber, "assigned_or_edited");
        continue;
      }
      applyItemOnto(req, item, markersByKey, now);
      dirty.add(req.id);
      dirtyMarkers.add(item.awbKey);
      note(req.id, "updated");
      updated += 1;
      continue;
    }
    if (logged.has(item.awbKey)) {
      skip(item.awbNumber, "already_logged");
      continue;
    }
    if (markersByKey.has(item.awbKey)) {
      skip(item.awbNumber, "already_imported");
      continue;
    }
    if (!needsPickup(item)) {
      skip(item.awbNumber, "past_pickup");
      continue;
    }
    queued.push(item);
  }

  const drafts = [];
  function findOpen(key) {
    for (const req of state.values()) {
      if (!req.kopeGroup || req.kopeGroup.key !== key) continue;
      if (!requestIsUntouched(req, markersByKey)) continue;
      if ((req.awbLines || []).length >= MAX_LINES) continue;
      return req;
    }
    return null;
  }

  for (const item of queued) {
    if (!customer) {
      skip(item.awbNumber, "no_customer");
      continue;
    }
    const open = findOpen(item.groupKey);
    if (open) {
      applyItemOnto(open, item, markersByKey, now);
      if (!onRequest.has(item.awbKey)) onRequest.set(item.awbKey, []);
      onRequest.get(item.awbKey).push(open.id);
      dirty.add(open.id);
      dirtyMarkers.add(item.awbKey);
      note(open.id, "created");
      created += 1;
      continue;
    }
    let draft = drafts.find((d) => d.groupKey === item.groupKey && d.items.length < MAX_LINES);
    if (!draft) {
      draft = { groupKey: item.groupKey, items: [] };
      drafts.push(draft);
    }
    draft.items.push(item);
    created += 1;
  }

  const creates = drafts.map((draft, index) => {
    const built = buildRequest(customer, draft.items, `new_${index + 1}`, now);
    const { id: _id, ...request } = built.request;
    return { request, markers: built.markers };
  });

  const updates = [];
  for (const id of dirty) {
    const req = state.get(id);
    const keys = new Set(lineKeys(req));
    const changedMarkers = [];
    for (const key of dirtyMarkers) {
      if (!keys.has(key)) continue;
      const marker = markersByKey.get(key);
      if (marker && marker.requestId === id) changedMarkers.push(marker);
    }
    updates.push({
      requestId: id,
      baseKeys: baseKeys.get(id) || "",
      patch: patchOf(req),
      markers: changedMarkers,
      stats: touchStats.get(id) || { updated: 0, created: 0 },
    });
  }

  return {
    creates,
    updates,
    skipped,
    reasons,
    counts: {
      feed: feed.length,
      invalid,
      created,
      updated,
      skipped: skippedCount,
      requestsCreated: creates.length,
    },
  };
}

const CLIENT_STAGES = {
  submitted: "requested",
  assigned: "assigned",
  accepted: "assigned",
  in_progress: "to_pickup",
  picked_up: "in_transit",
  completed: "delivered",
};

/** Status a customer is allowed to see. Invoiced is a billing state, so it shows as delivered. */
function clientStage(requestStatus, lineStatus) {
  if (requestStatus === "cancelled") return "cancelled";
  if (requestStatus === "invoiced") return "delivered";
  return CLIENT_STAGES[lineStatus] || "requested";
}

function publicAwb(req, line, meta) {
  return {
    awbNumber: String(line.awbNumber || ""),
    endCustomer: (meta && meta.endCustomer) || "",
    from: req.from || "",
    to: req.to || "",
    tripDate: req.tripDate || "",
    pickupTime: req.pickupTime || "",
    pieces: Number(line.qtyPieces) || 0,
    kilograms: Number(line.kilograms) || 0,
    driverName: line.assignedDriverName || "",
    stage: clientStage(req.status, line.status),
    flight: (meta && meta.flight) || "",
    origin: (meta && meta.origin) || "",
  };
}

/**
 * AWBs whose feed end-customer matches this person's account name.
 * Short names match nothing. The billed KOPE account is not given other
 * customers' rows here — they already own the trip requests.
 */
function awbsForEndCustomer(requests, customerName) {
  const wanted = normalizeName(customerName);
  if (wanted.length < 3 || wanted === normalizeName(BILLING_CLIENT_NAME)) return [];
  const rows = [];
  for (const req of requests || []) {
    const metas = req.kopeLines || {};
    for (const line of req.awbLines || []) {
      const key = awbKey(line.awbNumber);
      const meta = metas[key] || null;
      const endCustomer = meta && meta.endCustomer;
      if (!endCustomer || normalizeName(endCustomer) !== wanted) continue;
      rows.push(publicAwb(req, line, meta));
    }
  }
  rows.sort((a, b) => (b.tripDate + b.awbNumber).localeCompare(a.tripDate + a.awbNumber));
  return rows.slice(0, 500);
}

/** kopeLines map stored on the request so the client can show the end customer without a second read. */
function kopeLinesMap(markers) {
  const out = {};
  for (const marker of markers || []) {
    out[marker.awbKey] = {
      id: marker.feedId || "",
      version: marker.version || "",
      pieces: marker.pieces,
      kilograms: marker.kilograms,
      endCustomer: marker.endCustomer || "",
      flight: marker.flight || "",
      origin: marker.origin || "",
      feedStatus: marker.feedStatus || "",
      eta: marker.eta || null,
      arrivedAt: marker.arrivedAt || null,
    };
  }
  return out;
}

function sinceParam(cursorIso) {
  const t = Date.parse(cursorIso || "");
  if (!cursorIso || Number.isNaN(t)) return "";
  return new Date(t - 15 * 60 * 1000).toISOString();
}

async function fetchKopeFeed({ apiKey, since, fetchImpl, url }) {
  const key = String(apiKey || "");
  if (!key) return { ok: false, status: 0, error: "KOPE_FEED_API_KEY is empty." };
  const endpoint = new URL(url || FEED_URL);
  endpoint.searchParams.set("status", FEED_STATUSES.join(","));
  if (since) endpoint.searchParams.set("since", since);
  let res;
  try {
    res = await (fetchImpl || fetch)(endpoint.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    });
  } catch (_err) {
    return { ok: false, status: 0, error: "Could not reach the Kope feed." };
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (_err) {
    body = null;
  }
  if (!res.ok) {
    const hint =
      res.status === 401
        ? "Kope feed rejected the API key (401)."
        : res.status === 400
          ? "Kope feed rejected the query (400)."
          : res.status === 502
            ? "Kope feed's sheet is down (502)."
            : `Kope feed returned ${res.status}.`;
    return { ok: false, status: res.status, error: hint };
  }
  if (!body || !Array.isArray(body.data)) {
    return { ok: false, status: res.status, error: "Kope feed returned an unexpected payload." };
  }
  return {
    ok: true,
    status: res.status,
    generatedAt: clean(body.generated_at, 40),
    count: Number(body.count) || body.data.length,
    data: body.data,
  };
}

module.exports = {
  BILLING_CLIENT_NAME,
  FEED_URL,
  FEED_STATUSES,
  SOURCE,
  MAX_LINES,
  TIME_ZONE,
  awbKey,
  parseFeedItem,
  mapFeedItem,
  needsPickup,
  planKopeSync,
  requestIsUntouched,
  clientStage,
  publicAwb,
  awbsForEndCustomer,
  kopeLinesMap,
  sinceParam,
  fetchKopeFeed,
  lineKeys,
};
