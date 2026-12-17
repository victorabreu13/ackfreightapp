// Pure checks and document shapes for the dispatch write API.
// The stored trip request matches what Dispatch's "Create Trip Request"
// screen writes (src/screens/DispatchNewRequestScreen.tsx + TripRequestForm):
// the same fields, the same defaults, and no customer-notification payload.

const { awbKey, computeRollup } = require("./awbLogic");
const { sniffFile } = require("./guiasIntake");

const MAX_AWBS = 10;
const MAX_DOC_BYTES = 6 * 1024 * 1024;
const ULD_TYPES = ["Loose", "Skid", "PMC", "FQA", "PAG", "DQF", "ALF", "AKE"];
const PRIORITIES = ["Low", "Normal", "High"];
const CARGO_STATUSES = ["departed", "in_route", "arrived", "ready_for_pickup"];
const CARGO_LABELS = {
  departed: "Departed",
  in_route: "In route",
  arrived: "Arrived",
  ready_for_pickup: "Ready for pick up",
};
const CARGO_RANK = {
  departed: 0,
  in_route: 1,
  arrived: 2,
  ready_for_pickup: 3,
};
const DOC_SLOTS = {
  awb: { field: "awbFile", label: "AWB" },
  do: { field: "doFile", label: "Delivery Order/Ticket" },
  loa: { field: "loaFile", label: "Letter of Authorization" },
};
const ACTOR = "dispatch-api";

// Parameter names that would ask the API to email or push the customer.
// "Save and notify" on the trip edit screen is the UI path that does that.
// Any of these keys, at any depth, is refused before a write.
const FORBIDDEN_KEYS = new Set([
  "notify",
  "notify_customer",
  "notifycustomer",
  "email_customer",
  "emailcustomer",
  "save_and_notify",
  "saveandnotify",
  "send_email",
  "sendemail",
  "send_notification",
  "sendnotification",
  "customer_notify",
  "customernotify",
]);

const BUILTIN_PLACES = [
  "Miami International Airport (MIA)",
  "Atlas Air",
  "Amerijet International",
  "Avianca Cargo",
  "Tampa Cargo",
  "LATAM Cargo",
  "Kalitta Air",
  "UPS Airlines",
  "FedEx Express",
  "DHL Express",
  "DHL Aviation",
  "Polar Air Cargo",
  "Western Global Airlines",
  "Southern Air",
  "Capital Cargo International",
  "Sky Lease Cargo",
  "National Airlines",
  "AeroUnion",
  "MasAir",
  "Aerosucre",
  "Cargolux",
  "Qatar Airways Cargo",
  "Emirates SkyCargo",
  "Lufthansa Cargo",
  "Air France KLM Martinair Cargo",
  "IAG Cargo",
  "Iberia Cargo",
  "Turkish Cargo",
  "Cathay Cargo",
  "Air China Cargo",
  "China Airlines Cargo",
  "Korean Air Cargo",
  "Etihad Cargo",
  "Ethiopian Cargo",
  "Copa Airlines Cargo",
  "Aeromexico Cargo",
  "Aerolineas Argentinas Cargo",
  "Sky Airline Cargo",
  "Delta Cargo",
  "American Airlines Cargo",
  "United Cargo",
  "American Airlines",
  "Delta Air Lines",
  "United Airlines",
  "JetBlue",
  "Spirit Airlines",
  "Frontier Airlines",
  "Southwest Airlines",
  "Alaska Airlines",
  "Air Canada",
  "WestJet",
  "Avianca",
  "LATAM Airlines",
  "Copa Airlines",
  "Aeromexico",
  "Volaris",
  "Iberia",
  "Air Europa",
  "British Airways",
  "Virgin Atlantic",
  "Lufthansa",
  "Air France",
  "KLM",
  "Swiss",
  "Condor",
  "TAP Air Portugal",
  "Turkish Airlines",
  "Emirates",
  "Qatar Airways",
  "Etihad Airways",
  "Aerolineas Argentinas",
  "Sky Airline",
  "Wingo",
  "Arajet",
  "Bahamasair",
  "Caribbean Airlines",
  "Cayman Airways",
  "interCaribbean Airways",
  "Silver Airways",
  "Eastern Airlines",
  "Boliviana de Aviacion",
];

const BUILTIN_PLACE_KEYS = new Set(BUILTIN_PLACES.map(placeKey));

function fail(error, detail, extra) {
  return { ok: false, error, detail, ...(extra || {}) };
}

function placeKey(name) {
  return String(name == null ? "" : name)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function cleanSpace(value, max) {
  return String(value == null ? "" : value)
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max);
}

function cleanNotes(value, max) {
  return String(value == null ? "" : value)
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, max);
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Buffer);
}

function keyName(key) {
  return String(key || "")
    .toLowerCase()
    .replace(/-/g, "_");
}

function hasForbiddenKey(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasForbiddenKey);
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(keyName(key))) return true;
    if (hasForbiddenKey(value[key])) return true;
  }
  return false;
}

function onlyKeys(obj, allowed) {
  if (!isPlainObject(obj)) return "Request body must be a JSON object.";
  const ok = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!ok.has(key)) return `Unknown field "${key}".`;
  }
  return "";
}

function canonicalType(value) {
  const raw = String(value == null ? "" : value).trim();
  return ULD_TYPES.find((t) => t.toLowerCase() === raw.toLowerCase()) || "";
}

function canonicalCargo(value) {
  const raw = String(value == null ? "" : value).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (CARGO_STATUSES.includes(raw)) return raw;
  const aliases = {
    ready_for_pick_up: "ready_for_pickup",
    ready_for_pickup: "ready_for_pickup",
    inroute: "in_route",
  };
  if (aliases[raw]) return aliases[raw];
  const label = Object.keys(CARGO_LABELS).find((key) => CARGO_LABELS[key].toLowerCase() === String(value || "").trim().toLowerCase());
  return label || "";
}

function validDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function validTime(value) {
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(String(value || ""));
}

function pickNumber(raw, name) {
  if (typeof raw === "number" && Number.isFinite(raw)) return { ok: true, value: raw };
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw))) return { ok: true, value: Number(raw) };
  return fail("bad_request", `${name} must be a number.`);
}

// One AWB line, cleaned the way the trip form cleans it before setDoc.
function cleanAwbLine(raw, indexLabel) {
  if (!isPlainObject(raw)) return fail("bad_request", `${indexLabel} must be an object.`);
  const unknown = onlyKeys(raw, [
    "awb",
    "awb_number",
    "type",
    "pcs",
    "pieces",
    "qty_pieces",
    "kg",
    "kilograms",
    "notes",
    "driver_id",
    "hazmat",
    "un_number",
    "hazmat_class",
    "priority",
    "length_in",
    "width_in",
    "height_in",
  ]);
  if (unknown) return fail("bad_request", `${indexLabel}: ${unknown}`);

  const awbNumber = cleanSpace(raw.awb != null ? raw.awb : raw.awb_number, 40);
  const key = awbKey(awbNumber);
  if (!key) return fail("bad_request", `${indexLabel}: awb is required.`);

  const type = canonicalType(raw.type);
  if (!type) {
    return fail("bad_request", `${indexLabel}: type must be one of ${ULD_TYPES.join(", ")}.`);
  }

  const pcsRaw = raw.pcs != null ? raw.pcs : raw.pieces != null ? raw.pieces : raw.qty_pieces;
  const pcs = pickNumber(pcsRaw, "pcs");
  if (!pcs.ok) return fail("bad_request", `${indexLabel}: pcs must be a whole number from 1 to 9999.`);
  if (!Number.isInteger(pcs.value) || pcs.value < 1 || pcs.value > 9999) {
    return fail("bad_request", `${indexLabel}: pcs must be a whole number from 1 to 9999.`);
  }

  const kgRaw = raw.kg != null ? raw.kg : raw.kilograms;
  const kg = pickNumber(kgRaw, "kg");
  if (!kg.ok || !(kg.value > 0) || kg.value > 100000) {
    return fail("bad_request", `${indexLabel}: kg must be a weight greater than 0.`);
  }

  let notes = null;
  if (raw.notes != null) {
    if (typeof raw.notes !== "string") return fail("bad_request", `${indexLabel}: notes must be a string.`);
    notes = cleanNotes(raw.notes, 2000);
  }

  let driverId;
  if (Object.prototype.hasOwnProperty.call(raw, "driver_id")) {
    if (raw.driver_id === null) driverId = null;
    else if (typeof raw.driver_id === "string" && raw.driver_id.trim()) driverId = raw.driver_id.trim();
    else return fail("bad_request", `${indexLabel}: driver_id must be a driver uid or null.`);
  }

  if (raw.hazmat != null && typeof raw.hazmat !== "boolean") {
    return fail("bad_request", `${indexLabel}: hazmat must be true or false.`);
  }
  const hazmat = raw.hazmat === true;

  let priority = "Normal";
  if (raw.priority != null) {
    const found = PRIORITIES.find((p) => p.toLowerCase() === String(raw.priority).trim().toLowerCase());
    if (!found) return fail("bad_request", `${indexLabel}: priority must be Low, Normal, or High.`);
    priority = found;
  }

  const dims = {};
  for (const [field, label] of [
    ["length_in", "length_in"],
    ["width_in", "width_in"],
    ["height_in", "height_in"],
  ]) {
    if (raw[field] == null || raw[field] === "") {
      dims[label] = null;
      continue;
    }
    const n = pickNumber(raw[field], label);
    if (!n.ok || n.value < 0 || n.value > 10000) return fail("bad_request", `${indexLabel}: ${label} must be a number.`);
    dims[label] = n.value;
  }

  return {
    ok: true,
    line: {
      awbNumber,
      key,
      type,
      qtyPieces: pcs.value,
      kilograms: Math.round(kg.value * 100) / 100,
      notes,
      driverId,
      hazmat,
      unNumber: hazmat ? cleanSpace(raw.un_number, 20) || null : null,
      hazmatClass: hazmat ? cleanSpace(raw.hazmat_class, 20) || null : null,
      priority,
      lengthIn: dims.length_in,
      widthIn: dims.width_in,
      heightIn: dims.height_in,
    },
  };
}

// The line object TripRequestForm submits. `notes` is omitted unless the
// caller sent one: the form has no per-line notes field, so an empty line
// stays identical to a line created in the browser.
function buildAwbLine(line, driver) {
  const stored = {
    awbNumber: line.awbNumber,
    qtyPieces: line.qtyPieces,
    type: line.type,
    kilograms: line.kilograms,
    lengthIn: line.lengthIn,
    widthIn: line.widthIn,
    heightIn: line.heightIn,
    hazmat: line.hazmat,
    unNumber: line.unNumber,
    hazmatClass: line.hazmatClass,
    awbFile: null,
    loaFile: null,
    doFile: null,
    assignedDriverId: driver ? driver.id : null,
    assignedDriverName: driver ? driver.name : null,
    status: driver ? "assigned" : "submitted",
    priority: line.priority,
  };
  if (line.notes) stored.notes = line.notes;
  return stored;
}

function cleanCreateBody(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, [
    "customer_id",
    "trip_date",
    "pickup_time",
    "from",
    "to",
    "person_requesting",
    "notes",
    "awb_lines",
  ]);
  if (unknown) return fail("bad_request", unknown);

  const customerId = cleanSpace(body.customer_id, 128);
  if (!customerId) return fail("bad_request", "customer_id is required.");

  const tripDate = cleanSpace(body.trip_date, 10);
  if (!validDay(tripDate)) return fail("bad_request", "trip_date must be YYYY-MM-DD.");
  const pickupTime = cleanSpace(body.pickup_time, 5);
  if (!validTime(pickupTime)) return fail("bad_request", "pickup_time must be HH:mm (24-hour).");

  const from = cleanSpace(body.from, 120);
  const to = cleanSpace(body.to, 120);
  if (!from || !to) return fail("bad_request", "from and to are required.");

  const personRequesting = cleanSpace(body.person_requesting, 120);
  if (!personRequesting) return fail("bad_request", "person_requesting is required.");

  if (body.notes != null && typeof body.notes !== "string") {
    return fail("bad_request", "notes must be a string.");
  }
  const notes = body.notes == null ? "" : cleanNotes(body.notes, 2000);

  if (!Array.isArray(body.awb_lines) || body.awb_lines.length < 1) {
    return fail("bad_request", "awb_lines needs at least one AWB.");
  }
  if (body.awb_lines.length > MAX_AWBS) {
    return fail("awb_limit", `A trip request can have at most ${MAX_AWBS} AWBs.`);
  }

  const lines = [];
  const seen = new Set();
  for (let i = 0; i < body.awb_lines.length; i++) {
    const cleaned = cleanAwbLine(body.awb_lines[i], `awb_lines[${i}]`);
    if (!cleaned.ok) return cleaned;
    if (seen.has(cleaned.line.key)) {
      return fail("bad_request", `AWB ${cleaned.line.awbNumber} is listed twice.`);
    }
    seen.add(cleaned.line.key);
    lines.push(cleaned.line);
  }

  return {
    ok: true,
    value: { customerId, tripDate, pickupTime, from, to, personRequesting, notes, lines },
  };
}

// Same field order the screen writes: customer, submittedAt, rollup, form values, timestamps.
// awbKeys is the array onTripRequestIndexAwbKeys would add a moment later; writing
// it here is what makes the duplicate check true before that trigger runs.
function buildCreateDocument(value, customer, driversById, now) {
  const awbLines = value.lines.map((line) => buildAwbLine(line, line.driverId ? driversById[line.driverId] : null));
  const rollup = computeRollup(awbLines);
  const doc = {
    customerId: customer.id,
    customerName: customer.name,
    customerEmail: customer.email,
    submittedAt: now,
    status: rollup.status,
    assignedDriverIds: rollup.assignedDriverIds,
    assignedDriverNames: rollup.assignedDriverNames,
    tripDate: value.tripDate,
    from: value.from,
    pickupTime: value.pickupTime,
    to: value.to,
    personRequesting: value.personRequesting,
    notes: value.notes,
    awbLines,
    importFeeFiles: [],
    createdAt: now,
    updatedAt: now,
    awbKeys: awbKeysFromLines(rollup.status, awbLines),
  };
  return doc;
}

function awbKeysFromLines(status, awbLines) {
  const { awbKeysFromRequest } = require("./awbLogic");
  return awbKeysFromRequest({ status, awbLines });
}

function cleanAddLineBody(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, [
    "awb",
    "awb_number",
    "type",
    "pcs",
    "pieces",
    "qty_pieces",
    "kg",
    "kilograms",
    "notes",
    "driver_id",
    "hazmat",
    "un_number",
    "hazmat_class",
    "priority",
    "length_in",
    "width_in",
    "height_in",
  ]);
  if (unknown) return fail("bad_request", unknown);
  return cleanAwbLine(body, "line");
}

function cleanLinePatch(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, ["pcs", "pieces", "qty_pieces", "kg", "kilograms", "type", "notes"]);
  if (unknown) return fail("bad_request", unknown);
  const changes = {};
  if (body.pcs != null || body.pieces != null || body.qty_pieces != null) {
    const pcs = pickNumber(body.pcs != null ? body.pcs : body.pieces != null ? body.pieces : body.qty_pieces, "pcs");
    if (!pcs.ok || !Number.isInteger(pcs.value) || pcs.value < 1 || pcs.value > 9999) {
      return fail("bad_request", "pcs must be a whole number from 1 to 9999.");
    }
    changes.qtyPieces = pcs.value;
  }
  if (body.kg != null || body.kilograms != null) {
    const kg = pickNumber(body.kg != null ? body.kg : body.kilograms, "kg");
    if (!kg.ok || !(kg.value > 0) || kg.value > 100000) {
      return fail("bad_request", "kg must be a weight greater than 0.");
    }
    changes.kilograms = Math.round(kg.value * 100) / 100;
  }
  if (body.type != null) {
    const type = canonicalType(body.type);
    if (!type) return fail("bad_request", `type must be one of ${ULD_TYPES.join(", ")}.`);
    changes.type = type;
  }
  let notes;
  if (Object.prototype.hasOwnProperty.call(body, "notes")) {
    if (body.notes != null && typeof body.notes !== "string") return fail("bad_request", "notes must be a string.");
    notes = body.notes == null ? "" : cleanNotes(body.notes, 2000);
  }
  if (Object.keys(changes).length === 0 && notes === undefined) {
    return fail("bad_request", "Nothing to change. Send pcs, kg, type, or notes.");
  }
  return { ok: true, changes, notes };
}

function cleanHeaderPatch(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, [
    "allow_header_edit",
    "trip_date",
    "pickup_time",
    "from",
    "to",
    "person_requesting",
    "notes",
  ]);
  if (unknown) return fail("bad_request", unknown);
  if (body.allow_header_edit != null && typeof body.allow_header_edit !== "boolean") {
    return fail("bad_request", "allow_header_edit must be true or false.");
  }
  const headerKeys = ["trip_date", "pickup_time", "from", "to"].filter((k) => Object.prototype.hasOwnProperty.call(body, k));
  if (headerKeys.length > 0 && body.allow_header_edit !== true) {
    return fail(
      "header_edit_forbidden",
      "Changing date, time, From, or To requires allow_header_edit: true. The customer is not emailed."
    );
  }
  const patch = {};
  if (body.trip_date != null) {
    const tripDate = cleanSpace(body.trip_date, 10);
    if (!validDay(tripDate)) return fail("bad_request", "trip_date must be YYYY-MM-DD.");
    patch.tripDate = tripDate;
  }
  if (body.pickup_time != null) {
    const pickupTime = cleanSpace(body.pickup_time, 5);
    if (!validTime(pickupTime)) return fail("bad_request", "pickup_time must be HH:mm (24-hour).");
    patch.pickupTime = pickupTime;
  }
  if (body.from != null) {
    const from = cleanSpace(body.from, 120);
    if (!from) return fail("bad_request", "from cannot be empty.");
    patch.from = from;
  }
  if (body.to != null) {
    const to = cleanSpace(body.to, 120);
    if (!to) return fail("bad_request", "to cannot be empty.");
    patch.to = to;
  }
  if (body.person_requesting != null) {
    const person = cleanSpace(body.person_requesting, 120);
    if (!person) return fail("bad_request", "person_requesting cannot be empty.");
    patch.personRequesting = person;
  }
  if (body.notes != null) {
    if (typeof body.notes !== "string") return fail("bad_request", "notes must be a string.");
    patch.notes = cleanNotes(body.notes, 2000);
  }
  if (Object.keys(patch).length === 0) return fail("bad_request", "Nothing to change.");
  return { ok: true, patch, header: headerKeys.length > 0 };
}

function cleanAssignBody(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, ["driver_id"]);
  if (unknown) return fail("bad_request", unknown);
  if (!Object.prototype.hasOwnProperty.call(body, "driver_id")) {
    return fail("bad_request", "driver_id is required (a driver uid, or null to unassign).");
  }
  if (body.driver_id === null) return { ok: true, driverId: null };
  if (typeof body.driver_id !== "string" || !body.driver_id.trim()) {
    return fail("bad_request", "driver_id must be a driver uid or null.");
  }
  return { ok: true, driverId: body.driver_id.trim() };
}

function cleanCargoBody(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, ["status", "reject_backward"]);
  if (unknown) return fail("bad_request", unknown);
  if (body.reject_backward != null && typeof body.reject_backward !== "boolean") {
    return fail("bad_request", "reject_backward must be true or false.");
  }
  const rejectBackward = body.reject_backward !== false;
  if (body.status == null || String(body.status).trim() === "") {
    return fail("bad_request", "status is required. Clearing a cargo status is not available.");
  }
  const status = canonicalCargo(body.status);
  if (!status) {
    return fail(
      "bad_request",
      "status must be departed, in_route, arrived, or ready_for_pickup (Departed, In route, Arrived, Ready for pick up)."
    );
  }
  return { ok: true, status, rejectBackward };
}

function cargoMoveAllowed(current, next, rejectBackward) {
  if (!current) return { ok: true, changed: true };
  if (current === next) return { ok: true, changed: false };
  if (rejectBackward && CARGO_RANK[next] < CARGO_RANK[current]) {
    return fail(
      "backward_status",
      `Can't move ${CARGO_LABELS[current]} back to ${CARGO_LABELS[next]}. Pass reject_backward: false to allow it.`
    );
  }
  return { ok: true, changed: true };
}

function cleanUploadMeta(body) {
  if (hasForbiddenKey(body)) {
    return fail("customer_notify_forbidden", "This API never emails or notifies the customer.");
  }
  const unknown = onlyKeys(body, ["filename", "file_name", "content_base64", "pdf_base64", "replace"]);
  if (unknown) return fail("bad_request", unknown);
  if (body.replace != null && typeof body.replace !== "boolean") {
    return fail("bad_request", "replace must be true or false.");
  }
  const b64 = body.content_base64 != null ? body.content_base64 : body.pdf_base64;
  if (typeof b64 !== "string" || !b64.trim()) {
    return fail("bad_request", "content_base64 (a PDF, JPG, or PNG) is required.");
  }
  if (b64.length > 8000000) return fail("payload_too_large", "The file is larger than 6 MB.");
  const filename = cleanSpace(body.filename != null ? body.filename : body.file_name, 200);
  return {
    ok: true,
    replace: body.replace === true,
    filename: filename || "document.pdf",
    contentBase64: b64.trim(),
  };
}

function decodeUpload(meta) {
  let buffer;
  try {
    buffer = Buffer.from(meta.contentBase64, "base64");
  } catch (err) {
    return fail("bad_request", "content_base64 is not valid base64.");
  }
  if (!buffer.length) return fail("bad_request", "The file is empty.");
  if (buffer.length > MAX_DOC_BYTES) return fail("payload_too_large", "The file is larger than 6 MB.");
  const kind = sniffFile(buffer);
  if (!kind) return fail("unsupported_file", "Only PDF, JPG, and PNG files can be stored in an AWB slot.");
  return { ok: true, buffer, kind };
}

function contentTypeFor(kind) {
  if (kind === "pdf") return "application/pdf";
  if (kind === "png") return "image/png";
  return "image/jpeg";
}

function storageUrl(bucketName, path, token) {
  return (
    "https://firebasestorage.googleapis.com/v0/b/" +
    bucketName +
    "/o/" +
    encodeURIComponent(path) +
    "?alt=media&token=" +
    token
  );
}

// The form's upload path: tripRequestDocs/{customerId}/{requestId}/{slot}-{index}-{time}-{name}
function storagePath(customerId, requestId, slot, awbIndex, now, fileName) {
  const { safeName } = require("./zipDocs");
  return `tripRequestDocs/${customerId}/${requestId}/${slot}-${awbIndex}-${now}-${safeName(fileName)}`;
}

function slotFilled(line, slot) {
  const file = line && line[DOC_SLOTS[slot].field];
  return !!(file && file.url);
}

// A typed From/To is saved for the next suggestion unless it is already a
// built-in airline or already stored. Same rule as savePlaceIfNew, including
// the 2–80 character window (longer addresses stay on the trip only).
function placeToSave(name) {
  const clean = cleanSpace(name, 120);
  const key = placeKey(clean);
  if (clean.length < 2 || clean.length > 80 || !key) return null;
  if (BUILTIN_PLACE_KEYS.has(key)) return null;
  return { key, name: clean };
}

function applyLineNotes(line, notes) {
  const next = { ...line };
  if (notes) next.notes = notes;
  else delete next.notes;
  return next;
}

const LINE_TO_STAGE = {
  submitted: "requested",
  assigned: "assigned",
  accepted: "assigned",
  in_progress: "to_pickup",
  picked_up: "in_transit",
  completed: "delivered",
};

function tripStage(request) {
  if (!request) return "requested";
  if (request.status === "cancelled") return "cancelled";
  if (request.status === "invoiced") return "invoiced";
  const lines = request.awbLines || [];
  const open = lines.filter((l) => l.status !== "completed");
  if (lines.length > 0 && open.length === 0) return "delivered";
  if (lines.length === 0) {
    if (request.status === "completed") return "delivered";
    if (request.status === "in_progress") return "to_pickup";
    if (request.status === "assigned") return "assigned";
    return "requested";
  }
  const moving = open.filter((l) => l.status === "in_progress" || l.status === "picked_up");
  if (moving.length > 0) return moving.some((l) => l.status === "in_progress") ? "to_pickup" : "in_transit";
  if (open.some((l) => l.status === "assigned" || l.status === "accepted")) return "assigned";
  return "requested";
}

function fileSlotView(file) {
  return { filled: !!(file && file.url), name: file && file.name ? String(file.name) : null };
}

function publicLine(line, index, cargo) {
  const entry = cargo || null;
  return {
    index,
    awb: line.awbNumber || "",
    type: line.type || "",
    pcs: line.qtyPieces,
    kg: line.kilograms,
    notes: line.notes || null,
    priority: line.priority || "Normal",
    hazmat: line.hazmat === true,
    line_status: line.status || "submitted",
    driver: line.assignedDriverId ? { id: line.assignedDriverId, name: line.assignedDriverName || "" } : null,
    cargo_status: entry
      ? {
          status: entry.status,
          label: CARGO_LABELS[entry.status] || entry.status,
          updated_at: entry.updatedAt || null,
          by: entry.byName || null,
        }
      : null,
    documents: {
      awb: fileSlotView(line.awbFile),
      do: { ...fileSlotView(line.doFile), label: "Delivery Order/Ticket" },
      loa: { ...fileSlotView(line.loaFile), label: "Letter of Authorization" },
    },
  };
}

function publicRequest(id, data) {
  const cargo = data.cargoStatus || {};
  return {
    id,
    customer: { id: data.customerId || "", name: data.customerName || "" },
    trip_date: data.tripDate || "",
    pickup_time: data.pickupTime || "",
    from: data.from || "",
    to: data.to || "",
    person_requesting: data.personRequesting || "",
    notes: data.notes || "",
    status: data.status || "submitted",
    stage: tripStage(data),
    awb_count: (data.awbLines || []).length,
    lines: (data.awbLines || []).map((line, index) => publicLine(line, index, cargo[awbKey(line.awbNumber)])),
    created_at: data.createdAt || null,
    updated_at: data.updatedAt || null,
  };
}

function publicRequestSummary(id, data) {
  return {
    id,
    trip_date: data.tripDate || "",
    pickup_time: data.pickupTime || "",
    from: data.from || "",
    to: data.to || "",
    customer_name: data.customerName || "",
    status: data.status || "",
    stage: tripStage(data),
    awbs: (data.awbLines || []).map((line) => line.awbNumber).filter(Boolean),
  };
}

function parseMultipart(buffer, contentType) {
  const header = String(contentType || "");
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(header);
  if (!match) return fail("bad_request", "multipart body is missing a boundary.");
  const boundary = match[1] || match[2];
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  const sep = Buffer.from("--" + boundary);
  const fields = {};
  let file = null;
  let cursor = raw.indexOf(sep);
  if (cursor < 0) return fail("bad_request", "multipart body is not valid.");
  while (cursor >= 0) {
    const after = cursor + sep.length;
    if (raw[after] === 45 && raw[after + 1] === 45) break;
    let next = raw.indexOf(sep, after);
    if (next < 0) break;
    let chunk = raw.slice(after, next);
    if (chunk[0] === 13 && chunk[1] === 10) chunk = chunk.slice(2);
    else if (chunk[0] === 10) chunk = chunk.slice(1);
    if (chunk.length >= 2 && chunk[chunk.length - 2] === 13 && chunk[chunk.length - 1] === 10) {
      chunk = chunk.slice(0, -2);
    }
    const split = chunk.indexOf("\r\n\r\n");
    const splitN = split >= 0 ? split : chunk.indexOf("\n\n");
    const sepLen = split >= 0 ? 4 : 2;
    if (splitN < 0) {
      cursor = next;
      continue;
    }
    const head = chunk.slice(0, splitN).toString("utf8");
    const body = chunk.slice(splitN + sepLen);
    const nameMatch = /name="([^"]+)"/i.exec(head);
    const name = nameMatch ? nameMatch[1] : "";
    const fileMatch = /filename="([^"]*)"/i.exec(head);
    if (fileMatch && name) {
      file = { field: name, filename: fileMatch[1] || "document.pdf", buffer: body };
    } else if (name) {
      fields[name] = body.toString("utf8").trim();
    }
    cursor = next;
  }
  if (!file || !file.buffer || !file.buffer.length) {
    return fail("bad_request", 'Attach the file as multipart field "file".');
  }
  const replaceRaw = fields.replace;
  if (replaceRaw != null && replaceRaw !== "" && replaceRaw !== "true" && replaceRaw !== "false") {
    return fail("bad_request", 'multipart field "replace" must be true or false.');
  }
  return {
    ok: true,
    replace: replaceRaw === "true",
    filename: cleanSpace(fields.filename || file.filename, 200) || "document.pdf",
    buffer: file.buffer,
  };
}

module.exports = {
  ACTOR,
  MAX_AWBS,
  MAX_DOC_BYTES,
  ULD_TYPES,
  CARGO_STATUSES,
  CARGO_LABELS,
  CARGO_RANK,
  DOC_SLOTS,
  BUILTIN_PLACES,
  placeKey,
  hasForbiddenKey,
  cleanCreateBody,
  cleanAddLineBody,
  cleanLinePatch,
  cleanHeaderPatch,
  cleanAssignBody,
  cleanCargoBody,
  cleanUploadMeta,
  cleanAwbLine,
  buildAwbLine,
  buildCreateDocument,
  cargoMoveAllowed,
  canonicalCargo,
  decodeUpload,
  contentTypeFor,
  storageUrl,
  storagePath,
  slotFilled,
  placeToSave,
  applyLineNotes,
  tripStage,
  publicRequest,
  publicRequestSummary,
  parseMultipart,
  awbKeysFromLines,
};
