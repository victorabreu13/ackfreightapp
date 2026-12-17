// Read-only HTTP API for trip and AWB reports.
// REST routes are GET and HEAD only. POST is accepted only on /mcp, and that
// route only reads. Sale, cost, profit, and rates are included. Passwords,
// tokens, file links, GPS coordinates, chats, and license numbers are not.

const crypto = require("crypto");
const { defineSecret, defineString } = require("firebase-functions/params");
const { cleanAgreement } = require("./driverPay");

const READ_API_KEY = defineSecret("ACK_TRUCKING_READ_API_KEY");
// Firebase string param, read from the MCP_REQUIRE_KEY environment variable.
// Default "false" so deploy does not prompt. Only 1, true, yes, or on lock /mcp.
const MCP_REQUIRE_KEY = defineString("MCP_REQUIRE_KEY", {
  default: "false",
  description: "When 1, true, yes, or on, POST /mcp requires the read API bearer key. Default false.",
});

const TIME_ZONE = "America/New_York";
const MAX_DAYS = 92;
const PAY_BASES = ["perTrip", "perKilogram", "perUld"];
const STAGES = [
  "requested",
  "assigned",
  "to_pickup",
  "in_transit",
  "delivered",
  "invoiced",
  "cancelled",
];
const REQUEST_STATUSES = ["submitted", "assigned", "in_progress", "completed", "invoiced", "cancelled"];
const LINE_TO_STAGE = {
  submitted: "requested",
  assigned: "assigned",
  accepted: "assigned",
  in_progress: "to_pickup",
  picked_up: "in_transit",
  completed: "delivered",
};
const QUERY_KEYS = [
  "from",
  "to",
  "date_field",
  "limit",
  "cursor",
  "stage",
  "status",
  "customer",
  "driver",
  "awb",
  "source",
  "end_customer",
];
const TRIP_REQUEST_QUERY = QUERY_KEYS;
const TRIP_QUERY = ["from", "to", "date_field", "limit", "cursor", "driver", "awb"];
const SUMMARY_QUERY = [
  "from",
  "to",
  "date_field",
  "stage",
  "status",
  "customer",
  "driver",
  "awb",
  "source",
  "end_customer",
];
const DRIVER_QUERY = ["driver", "limit", "cursor"];
const CUSTOMER_QUERY = ["customer", "limit", "cursor"];

const DROP_KEYS = {
  email: true,
  customeremail: true,
  driveremail: true,
  pushtoken: true,
  password: true,
  pass: true,
  token: true,
  idtoken: true,
  refreshtoken: true,
  accesstoken: true,
  apikey: true,
  secret: true,
  authorization: true,
  quickbookscustomerid: true,
  signaturestrokes: true,
  driverlocations: true,
  startedlocation: true,
  pickeduplocation: true,
  completedlocation: true,
  locationtrails: true,
  awbfile: true,
  loafile: true,
  dofile: true,
  importfeefiles: true,
  prooffiles: true,
  signature: true,
  license: true,
  licensenumber: true,
  driverlicense: true,
  dlnumber: true,
  lat: true,
  lng: true,
  latitude: true,
  longitude: true,
};

function blankMap() {
  return Object.create(null);
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function nyParts(ms) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const bag = blankMap();
  for (const part of parts) bag[part.type] = part.value;
  let year = Number(bag.year);
  let month = Number(bag.month);
  let day = Number(bag.day);
  let hour = Number(bag.hour);
  if (hour === 24) {
    hour = 0;
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  }
  return {
    year,
    month,
    day,
    hour,
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

function formatNyDate(ms) {
  const p = nyParts(ms);
  return p.year + "-" + pad(p.month) + "-" + pad(p.day);
}

function nyOffsetMinutes(ms) {
  const p = nyParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - ms) / 60000);
}

function addCalendarDays(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.getUTCFullYear() + "-" + pad(dt.getUTCMonth() + 1) + "-" + pad(dt.getUTCDate());
}

function zonedMidnight(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  let utc = Date.UTC(y, m - 1, d, 5, 0, 0);
  for (let i = 0; i < 4; i += 1) {
    const off = nyOffsetMinutes(utc);
    utc = Date.UTC(y, m - 1, d, 0, 0, 0) - off * 60000;
  }
  return utc;
}

function nyDayBounds(ymd) {
  const start = zonedMidnight(ymd);
  const endExclusive = zonedMidnight(addCalendarDays(ymd, 1));
  return { start, endInclusive: endExclusive - 1 };
}

function daysInclusive(from, to) {
  const a = Date.parse(from + "T00:00:00Z");
  const b = Date.parse(to + "T00:00:00Z");
  return Math.round((b - a) / 86400000) + 1;
}

function defaultDateWindow(nowMs) {
  const to = formatNyDate(nowMs);
  const from = addCalendarDays(to, -(MAX_DAYS - 1));
  return { from, to };
}

function isCalendarDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseBound(raw) {
  if (isCalendarDay(raw)) return { kind: "day", day: raw };
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  return { kind: "instant", ms, day: formatNyDate(ms) };
}

function boundStart(bound) {
  if (bound.kind === "instant") return bound.ms;
  return nyDayBounds(bound.day).start;
}

function boundEnd(bound) {
  if (bound.kind === "instant") return bound.ms;
  return nyDayBounds(bound.day).endInclusive;
}

function lineStage(line) {
  return LINE_TO_STAGE[line && line.status] || "requested";
}

function isLineMoving(line) {
  return !!line && (line.status === "in_progress" || line.status === "picked_up");
}

// Same rules as src/utils/tripStatus.ts. Stored statuses are not changed.
function tripStage(request) {
  if (!request) return "requested";
  if (request.status === "cancelled") return "cancelled";
  if (request.status === "invoiced") return "invoiced";
  const lines = request.awbLines || [];
  const open = lines.filter((line) => line.status !== "completed");
  if (lines.length > 0 && open.length === 0) return "delivered";
  if (lines.length === 0) {
    if (request.status === "completed") return "delivered";
    if (request.status === "in_progress") return "to_pickup";
    if (request.status === "assigned") return "assigned";
    return "requested";
  }
  const moving = open.filter(isLineMoving);
  if (moving.length > 0) {
    return moving.some((line) => line.status === "in_progress") ? "to_pickup" : "in_transit";
  }
  if (open.some((line) => line.status === "assigned" || line.status === "accepted")) return "assigned";
  return "requested";
}

function effectiveLineStage(request, line) {
  if (request && request.status === "cancelled") return "cancelled";
  if (request && request.status === "invoiced") return "invoiced";
  return lineStage(line);
}

function awbKey(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function publicSource(raw) {
  const value = String(raw || "").toLowerCase();
  if (value === "kope-feed" || value === "kope") return "kope";
  if (value === "ack-guias" || value === "guias") return "guias";
  return "manual";
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function moneyNum(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return round2(value);
}

function numOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value, max) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function clip(value, max) {
  const s = typeof value === "string" ? value : "";
  return s.length > max ? s.slice(0, max) : s;
}

function enumOrNull(value, allowed) {
  return allowed.indexOf(value) === -1 ? null : value;
}

function dayOrNull(value) {
  return typeof value === "string" && isCalendarDay(value) ? value : null;
}

function stringList(values, max) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const value of values) {
    const s = text(value, max);
    if (s) out.push(s);
  }
  return out;
}

function containsFold(hay, needle) {
  return String(hay || "")
    .toLowerCase()
    .indexOf(String(needle || "").trim().toLowerCase()) !== -1;
}

function hasStoredFile(file) {
  if (!file) return false;
  if (typeof file === "string") return file.trim().length > 0;
  return typeof file === "object";
}

function hasSignature(trip) {
  if (!trip) return false;
  if (trip.signature) return true;
  return Array.isArray(trip.signatureStrokes) && trip.signatureStrokes.length > 0;
}

function uldCountOf(trip) {
  if (trip && typeof trip.uldCount === "number" && Number.isFinite(trip.uldCount)) return trip.uldCount;
  const types = trip && Array.isArray(trip.unitTypes) ? trip.unitTypes : [];
  let count = 0;
  for (const type of types) {
    if (type && type !== "Loose" && type !== "Skid") count += 1;
  }
  return count;
}

function tripRateCost(trip, payType, payRate) {
  if (payRate == null || !payType) return null;
  if (payType === "perTrip") return payRate;
  if (payType === "perUld") return round2(payRate * uldCountOf(trip));
  if (payType === "perKilogram") return round2(payRate * (numOrNull(trip.kilograms) || 0));
  return null;
}

function payDocId(requestId, index) {
  return requestId + "_" + index;
}

function kopeForLine(req, awbNumber) {
  const empty = { endCustomer: null, flight: null, origin: null, eta: null, arrivedAt: null };
  const map = req && req.kopeLines;
  if (!map || typeof map !== "object") return empty;
  const key = awbKey(awbNumber);
  const digits = String(awbNumber || "").replace(/\D/g, "");
  const entry = map[key] || map[digits] || map[String(awbNumber || "").trim()] || null;
  if (!entry || typeof entry !== "object") return empty;
  return {
    endCustomer: text(entry.endCustomer, 200),
    flight: text(entry.flight, 40),
    origin: text(entry.origin, 80),
    eta: entry.eta == null || entry.eta === "" ? null : text(String(entry.eta), 40),
    arrivedAt: entry.arrivedAt == null || entry.arrivedAt === "" ? null : text(String(entry.arrivedAt), 40),
  };
}

function shapeKopeGroup(group) {
  if (!group || typeof group !== "object") return null;
  const key = text(group.key, 120);
  const tripDate = text(group.tripDate, 20);
  if (!key && !tripDate) return null;
  return { key, tripDate };
}

function shapeCargo(cargo) {
  const out = blankMap();
  if (!cargo || typeof cargo !== "object") return out;
  const keys = Object.keys(cargo);
  for (const key of keys) {
    const entry = cargo[key];
    if (!entry || typeof entry !== "object") continue;
    out[String(key).slice(0, 64)] = {
      status: text(entry.status, 40),
      updatedAt: numOrNull(entry.updatedAt),
    };
  }
  return out;
}

function shapePay(pay, override) {
  if (!pay && !override) return null;
  const amount = pay ? moneyNum(pay.amount) : null;
  const waitAmount = pay && moneyNum(pay.waitAmount) != null ? moneyNum(pay.waitAmount) : 0;
  const adjustmentAmount =
    pay && pay.adjustment && moneyNum(pay.adjustment.amount) != null ? moneyNum(pay.adjustment.amount) : 0;
  const overrideAmount = override ? moneyNum(override.amount) : null;
  const cost = amount == null ? null : round2(amount + waitAmount + adjustmentAmount);
  const breakdown = [];
  const parts = pay && Array.isArray(pay.breakdown) ? pay.breakdown : [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const label = text(part.label, 120);
    const partAmount = moneyNum(part.amount);
    if (!label && partAmount == null) continue;
    breakdown.push({ label: label || "", amount: partAmount });
  }
  return {
    amount,
    currency: "USD",
    status: pay ? enumOrNull(pay.status, ["quoted", "unset"]) : null,
    source: pay ? enumOrNull(pay.source, ["rule", "override", "unset"]) : null,
    breakdown,
    waitAmount,
    adjustmentAmount,
    adjustmentReason: pay && pay.adjustment ? text(pay.adjustment.reason, 200) : null,
    overrideAmount,
    overrideReason: override ? text(override.reason, 200) : null,
    cost,
  };
}

function requestMoney(req, rawLines, shapedLines) {
  const sale = moneyNum(req && req.quotedAmount);
  let cost = 0;
  let costComplete = true;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const pay = shapedLines[i] && shapedLines[i].pay;
    const needsPay = !!(line && line.assignedDriverId);
    if (!pay || typeof pay.cost !== "number") {
      if (needsPay) costComplete = false;
      continue;
    }
    cost += pay.cost;
  }
  cost = round2(cost);
  const profit = sale == null || !costComplete ? null : round2(sale - cost);
  return { sale, cost, profit, currency: "USD", cost_complete: costComplete };
}

function shapeLine(req, line, index, ctx) {
  const safe = line || {};
  const payId = payDocId(req.id, index);
  const driver = safe.assignedDriverId ? ctx.users[safe.assignedDriverId] : null;
  const kope = kopeForLine(req, safe.awbNumber);
  return {
    index,
    awbNumber: text(safe.awbNumber, 40) || "",
    qtyPieces: numOrNull(safe.qtyPieces),
    type: text(safe.type, 20),
    kilograms: numOrNull(safe.kilograms),
    lengthIn: numOrNull(safe.lengthIn),
    widthIn: numOrNull(safe.widthIn),
    heightIn: numOrNull(safe.heightIn),
    hazmat: safe.hazmat === true,
    unNumber: text(safe.unNumber, 20),
    hazmatClass: text(safe.hazmatClass, 20),
    priority: text(safe.priority, 20),
    assignedDriverName: text(safe.assignedDriverName, 200),
    status: text(safe.status, 40),
    stage: effectiveLineStage(req, safe),
    acceptedAt: numOrNull(safe.acceptedAt),
    startedAt: numOrNull(safe.startedAt),
    pickedUpAt: numOrNull(safe.pickedUpAt),
    tripLogId: text(safe.tripLogId, 120),
    endCustomer: kope.endCustomer,
    flight: kope.flight,
    origin: kope.origin,
    eta: kope.eta,
    arrivedAt: kope.arrivedAt,
    has_awb_file: hasStoredFile(safe.awbFile),
    has_loa_file: hasStoredFile(safe.loaFile),
    has_do_file: hasStoredFile(safe.doFile),
    driverPayType: enumOrNull(driver && driver.payType, PAY_BASES),
    driverPayRate: moneyNum(driver && driver.payRate),
    pay: shapePay(ctx.pays[payId], ctx.overrides[payId]),
  };
}

function shapeRequest(req, ctx) {
  const rawLines = req.awbLines || [];
  const awbLines = [];
  for (let i = 0; i < rawLines.length; i += 1) awbLines.push(shapeLine(req, rawLines[i], i, ctx));
  const customer = req.customerId ? ctx.users[req.customerId] : null;
  const money = requestMoney(req, rawLines, awbLines);
  return {
    id: req.id,
    customerName: text(req.customerName, 200) || "",
    personRequesting: text(req.personRequesting, 200) || "",
    tripDate: text(req.tripDate, 20),
    pickupTime: text(req.pickupTime, 10),
    from: text(req.from, 300) || "",
    to: text(req.to, 300) || "",
    status: text(req.status, 40),
    stage: tripStage(req),
    submittedAt: numOrNull(req.submittedAt),
    createdAt: numOrNull(req.createdAt),
    updatedAt: numOrNull(req.updatedAt),
    assignedDriverNames: stringList(req.assignedDriverNames, 200),
    source: publicSource(req.source),
    kopeGroup: shapeKopeGroup(req.kopeGroup),
    notes: clip(req.notes, 400),
    invoicedAt: typeof req.invoicedAt === "number" ? formatNyDate(req.invoicedAt) : null,
    quotedAmount: money.sale,
    quoteStatus: enumOrNull(req.quoteStatus, ["quoted", "no quote"]),
    quoteBasis: enumOrNull(req.quoteBasis, PAY_BASES),
    quickbooksInvoiceId: text(req.quickbooksInvoiceId, 80),
    billType: enumOrNull(customer && customer.billType, PAY_BASES),
    billRate: moneyNum(customer && customer.billRate),
    money,
    awbLines,
    cargoStatus: shapeCargo(req.cargoStatus),
  };
}

function flattenLine(shaped, line) {
  return {
    requestId: shaped.id,
    customerName: shaped.customerName,
    personRequesting: shaped.personRequesting,
    tripDate: shaped.tripDate,
    pickupTime: shaped.pickupTime,
    from: shaped.from,
    to: shaped.to,
    requestStatus: shaped.status,
    requestStage: shaped.stage,
    source: shaped.source,
    quotedAmount: shaped.quotedAmount,
    quoteStatus: shaped.quoteStatus,
    quoteBasis: shaped.quoteBasis,
    quickbooksInvoiceId: shaped.quickbooksInvoiceId,
    billType: shaped.billType,
    billRate: shaped.billRate,
    requestSale: shaped.money.sale,
    requestCost: shaped.money.cost,
    requestProfit: shaped.money.profit,
    cost_complete: shaped.money.cost_complete,
    index: line.index,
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
    priority: line.priority,
    assignedDriverName: line.assignedDriverName,
    status: line.status,
    stage: line.stage,
    acceptedAt: line.acceptedAt,
    startedAt: line.startedAt,
    pickedUpAt: line.pickedUpAt,
    tripLogId: line.tripLogId,
    endCustomer: line.endCustomer,
    flight: line.flight,
    origin: line.origin,
    eta: line.eta,
    arrivedAt: line.arrivedAt,
    has_awb_file: line.has_awb_file,
    has_loa_file: line.has_loa_file,
    has_do_file: line.has_do_file,
    driverPayType: line.driverPayType,
    driverPayRate: line.driverPayRate,
    pay: line.pay,
  };
}

function shapeTrip(trip, profile) {
  const payType = enumOrNull(profile && profile.payType, PAY_BASES);
  const payRate = moneyNum(profile && profile.payRate);
  return {
    id: trip.id,
    driverName: text(trip.driverName, 200) || "",
    date: text(trip.date, 20),
    timeStart: text(trip.timeStart, 10),
    timeFinish: text(trip.timeFinish, 10),
    from: text(trip.from, 300) || "",
    to: text(trip.to, 300) || "",
    qty: numOrNull(trip.qty),
    unitTypes: stringList(trip.unitTypes, 20),
    uldNumbers: stringList(trip.uldNumbers, 40),
    awbNumber: text(trip.awbNumber, 200) || "",
    kilograms: numOrNull(trip.kilograms),
    uldCount: uldCountOf(trip),
    notes: clip(trip.notes, 400),
    paid: trip.paid === true,
    invoiced: trip.invoiced === true,
    createdAt: numOrNull(trip.createdAt),
    proof_count: Array.isArray(trip.proofFiles) ? trip.proofFiles.length : 0,
    has_signature: hasSignature(trip),
    payType,
    payRate,
    cost: tripRateCost(trip, payType, payRate),
  };
}

function shapeDriver(doc, agreement) {
  return {
    uid: doc.id,
    name: text(doc.name, 200) || "",
    active: doc.active !== false,
    onDuty: doc.onDuty === true,
    payType: enumOrNull(doc.payType, PAY_BASES),
    payRate: moneyNum(doc.payRate),
    dailyMinPay: moneyNum(doc.dailyMinPay),
    dailyMinPayFrom: dayOrNull(doc.dailyMinPayFrom),
    dailyMinPayUntil: dayOrNull(doc.dailyMinPayUntil),
    payAgreement: agreement ? cleanAgreement(agreement) : null,
  };
}

function shapeCustomer(doc) {
  return {
    uid: doc.id,
    name: text(doc.name, 200) || "",
    active: doc.active !== false,
    billType: enumOrNull(doc.billType, PAY_BASES),
    billRate: moneyNum(doc.billRate),
  };
}

function driverMatch(req, filter) {
  const raw = String(filter || "").trim();
  const ids = req.assignedDriverIds || [];
  for (const id of ids) {
    if (String(id) === raw) return true;
  }
  const names = req.assignedDriverNames || [];
  for (const name of names) {
    if (containsFold(name, raw)) return true;
  }
  const lines = req.awbLines || [];
  for (const line of lines) {
    if (line && String(line.assignedDriverId || "") === raw) return true;
    if (line && containsFold(line.assignedDriverName, raw)) return true;
  }
  return false;
}

function lineDriverMatch(line, filter) {
  const raw = String(filter || "").trim();
  if (line && String(line.assignedDriverId || "") === raw) return true;
  return !!(line && containsFold(line.assignedDriverName, raw));
}

function requestHasAwb(req, key) {
  const lines = req.awbLines || [];
  for (const line of lines) {
    if (awbKey(line && line.awbNumber) === key) return true;
  }
  return false;
}

function requestHasEndCustomer(req, filter) {
  const lines = req.awbLines || [];
  for (const line of lines) {
    if (containsFold(kopeForLine(req, line && line.awbNumber).endCustomer, filter)) return true;
  }
  return false;
}

function requestLevelMatch(req, filters) {
  if (filters.statuses.length && filters.statuses.indexOf(req.status) === -1) return false;
  if (filters.customer && !containsFold(req.customerName, filters.customer)) return false;
  if (filters.source && publicSource(req.source) !== filters.source) return false;
  return true;
}

function requestMatches(req, filters) {
  if (!requestLevelMatch(req, filters)) return false;
  if (filters.stages.length && filters.stages.indexOf(tripStage(req)) === -1) return false;
  if (filters.driver && !driverMatch(req, filters.driver)) return false;
  if (filters.awbKey && !requestHasAwb(req, filters.awbKey)) return false;
  if (filters.endCustomer && !requestHasEndCustomer(req, filters.endCustomer)) return false;
  return true;
}

function flatLineMatch(req, line, filters) {
  if (!requestLevelMatch(req, filters)) return false;
  if (filters.stages.length && filters.stages.indexOf(effectiveLineStage(req, line)) === -1) return false;
  if (filters.driver && !lineDriverMatch(line, filters.driver)) return false;
  if (filters.awbKey && awbKey(line && line.awbNumber) !== filters.awbKey) return false;
  if (filters.endCustomer && !containsFold(kopeForLine(req, line && line.awbNumber).endCustomer, filters.endCustomer)) {
    return false;
  }
  return true;
}

function tripMatches(trip, filters) {
  if (filters.driver) {
    const raw = filters.driver.trim();
    const idMatch = trip.driverId && String(trip.driverId) === raw;
    const nameMatch = containsFold(trip.driverName, raw);
    if (!idMatch && !nameMatch) return false;
  }
  if (filters.awbKey) {
    let found = false;
    const parts = String(trip.awbNumber || "").split(/[,;\n]/);
    for (const part of parts) {
      if (awbKey(part) === filters.awbKey) found = true;
    }
    const keys = Array.isArray(trip.awbKeys) ? trip.awbKeys : [];
    for (const key of keys) {
      if (key === filters.awbKey) found = true;
    }
    if (!found) return false;
  }
  return true;
}

function cmpDesc(a, b) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (a < b) return 1;
  if (a > b) return -1;
  return 0;
}

function sortByField(docs, field) {
  return docs.slice().sort((a, b) => cmpDesc(a[field], b[field]) || cmpDesc(a.id, b.id));
}

function sortAwbRows(rows, field) {
  return rows.slice().sort((a, b) => {
    const byField = cmpDesc(a.request[field], b.request[field]);
    if (byField) return byField;
    const byId = cmpDesc(a.request.id, b.request.id);
    if (byId) return byId;
    return a.index - b.index;
  });
}

function encodeCursor(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8"));
    if (!parsed || typeof parsed.id !== "string" || !parsed.id) return { error: true };
    return parsed;
  } catch (err) {
    return { error: true };
  }
}

function paginate(items, limit, cursor, idOf) {
  if (cursor && cursor.error) return { error: "invalid cursor" };
  let start = 0;
  if (cursor) {
    const idx = items.findIndex((item) => idOf(item) === cursor.id);
    if (idx < 0) return { error: "invalid cursor" };
    start = idx + 1;
  }
  const slice = items.slice(start, start + limit);
  const hasMore = start + limit < items.length;
  const next = hasMore && slice.length > 0 ? encodeCursor({ id: idOf(slice[slice.length - 1]) }) : null;
  return { slice, next, total: items.length };
}

function snapExists(snap) {
  if (!snap) return false;
  if (typeof snap.exists === "function") return snap.exists() === true;
  return snap.exists === true;
}

function docData(snap) {
  return Object.assign({}, (snap && snap.data && snap.data()) || {}, { id: snap.id });
}

async function readAll(db, refs) {
  if (refs.length === 0) return [];
  if (typeof db.getAll === "function") return db.getAll.apply(db, refs);
  const snaps = [];
  for (const ref of refs) snaps.push(await ref.get());
  return snaps;
}

async function loadDocsById(db, collectionName, ids) {
  const out = blankMap();
  const unique = [];
  for (const id of ids) {
    if (!id || unique.indexOf(id) !== -1) continue;
    unique.push(id);
  }
  const chunkSize = 100;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const slice = unique.slice(i, i + chunkSize);
    const refs = slice.map((id) => db.collection(collectionName).doc(id));
    const snaps = await readAll(db, refs);
    for (let n = 0; n < snaps.length; n += 1) {
      const snap = snaps[n];
      if (snapExists(snap)) out[slice[n]] = docData(snap);
    }
  }
  return out;
}

async function fetchRange(db, collectionName, field, low, high) {
  const snap = await db.collection(collectionName).where(field, ">=", low).where(field, "<=", high).get();
  const docs = [];
  for (const doc of snap.docs) docs.push(docData(doc));
  return docs;
}

async function loadRequestContext(db, requests) {
  const userIds = [];
  const payIds = [];
  for (const req of requests) {
    if (req.customerId) userIds.push(req.customerId);
    const lines = req.awbLines || [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line && line.assignedDriverId) userIds.push(line.assignedDriverId);
      payIds.push(payDocId(req.id, i));
    }
  }
  const users = await loadDocsById(db, "users", userIds);
  const pays = await loadDocsById(db, "awbPay", payIds);
  const overrides = await loadDocsById(db, "awbPayOverrides", payIds);
  return { users, pays, overrides };
}

function requestQuery(dateField) {
  return { field: dateField, string: dateField === "tripDate" };
}

function tripQuery(dateField) {
  if (dateField === "tripDate") return { field: "date", string: true };
  if (dateField === "submittedAt") return { field: "createdAt", string: false };
  return { field: "updatedAt", string: false };
}

function queryBounds(isString, fromBound, toBound) {
  if (isString) return { low: fromBound.day, high: toBound.day };
  return { low: boundStart(fromBound), high: boundEnd(toBound) };
}

function emptyStages() {
  const out = blankMap();
  for (const stage of STAGES) out[stage] = 0;
  return out;
}

function bump(map, key) {
  const name = key ? String(key) : "(none)";
  map[name] = (map[name] || 0) + 1;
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

function sha256(value) {
  const hash = crypto.createHash("sha256");
  const write = hash["update"];
  write.call(hash, String(value), "utf8");
  return hash.digest();
}

function keysMatch(provided, expected) {
  if (!provided || !expected) return false;
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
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
  if (path === "/readApi") path = "/";
  else if (path.indexOf("/readApi/") === 0) path = path.slice("/readApi".length);
  if (path === "/api/v1") path = "/";
  else if (path.indexOf("/api/v1/") === 0) path = path.slice("/api/v1".length);
  return path || "/";
}

function queryMap(req) {
  if (req && req.query && typeof req.query === "object") return req.query;
  const url = String((req && req.url) || "");
  const i = url.indexOf("?");
  if (i < 0) return blankMap();
  const params = new URLSearchParams(url.slice(i + 1));
  const out = blankMap();
  for (const [key, value] of params.entries()) {
    if (out[key] == null) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  }
  return out;
}

function singleParam(q, name) {
  const value = q ? q[name] : "";
  if (Array.isArray(value)) return String(value[0] == null ? "" : value[0]).trim();
  return value == null ? "" : String(value).trim();
}

function listParam(q, name) {
  const value = q ? q[name] : "";
  if (value == null || value === "") return [];
  const parts = Array.isArray(value) ? value : [value];
  const out = [];
  for (const part of String(parts.join(",")).split(",")) {
    const trimmed = part.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function parseLimit(raw) {
  if (!raw) return { limit: 50 };
  if (!/^\d+$/.test(raw)) return { error: "limit must be an integer from 1 to 200" };
  const n = Number(raw);
  if (n < 1 || n > 200) return { error: "limit must be an integer from 1 to 200" };
  return { limit: n };
}

function parseWindow(q, nowMs) {
  const dateField = singleParam(q, "date_field") || "tripDate";
  if (dateField !== "tripDate" && dateField !== "updatedAt" && dateField !== "submittedAt") {
    return { error: "date_field must be tripDate, updatedAt, or submittedAt" };
  }
  const fromRaw = singleParam(q, "from");
  const toRaw = singleParam(q, "to");
  let fromBound;
  let toBound;
  if (!fromRaw && !toRaw) {
    const window = defaultDateWindow(nowMs);
    fromBound = { kind: "day", day: window.from };
    toBound = { kind: "day", day: window.to };
  } else if (!fromRaw || !toRaw) {
    return { error: "from and to must be provided together" };
  } else {
    fromBound = parseBound(fromRaw);
    toBound = parseBound(toRaw);
    if (!fromBound || !toBound) return { error: "from and to must be YYYY-MM-DD or ISO-8601" };
  }
  if (boundStart(fromBound) > boundEnd(toBound)) return { error: "from must be on or before to" };
  const span = daysInclusive(fromBound.day, toBound.day);
  if (span > MAX_DAYS) {
    return { error: "from/to spans " + span + " days; the maximum is " + MAX_DAYS };
  }
  return { dateField, fromBound, toBound };
}

function parseFilters(q) {
  const stages = listParam(q, "stage").map((stage) => stage.toLowerCase());
  for (const stage of stages) {
    if (STAGES.indexOf(stage) === -1) return { error: "unknown stage: " + stage };
  }
  const statuses = listParam(q, "status");
  for (const status of statuses) {
    if (REQUEST_STATUSES.indexOf(status) === -1) return { error: "unknown status: " + status };
  }
  const source = singleParam(q, "source").toLowerCase();
  if (source && source !== "kope" && source !== "guias" && source !== "manual") {
    return { error: "source must be kope, guias, or manual" };
  }
  const awbRaw = singleParam(q, "awb");
  if (awbRaw && !awbKey(awbRaw)) return { error: "awb is empty" };
  return {
    stages,
    statuses,
    customer: singleParam(q, "customer"),
    driver: singleParam(q, "driver"),
    awbKey: awbKey(awbRaw),
    source,
    endCustomer: singleParam(q, "end_customer"),
  };
}

function rejectParams(q, allowed) {
  for (const key of QUERY_KEYS) {
    if (allowed.indexOf(key) === -1 && singleParam(q, key)) {
      return key + " is not supported on this endpoint";
    }
  }
  return "";
}

function parseListQuery(q, nowMs, allowed) {
  const rejected = rejectParams(q, allowed);
  if (rejected) return { error: rejected };
  const limitParsed = parseLimit(singleParam(q, "limit"));
  if (limitParsed.error) return { error: limitParsed.error };
  const cursor = decodeCursor(singleParam(q, "cursor"));
  if (cursor && cursor.error) return { error: "invalid cursor" };
  const window = parseWindow(q, nowMs);
  if (window.error) return { error: window.error };
  const filters = parseFilters(q);
  if (filters.error) return { error: filters.error };
  return {
    limit: limitParsed.limit,
    cursor,
    dateField: window.dateField,
    fromBound: window.fromBound,
    toBound: window.toBound,
    filters,
  };
}

function dropKey(key) {
  const lowered = String(key).toLowerCase();
  if (DROP_KEYS[lowered]) return true;
  if (lowered.endsWith("token") || lowered.endsWith("password") || lowered.endsWith("secret")) return true;
  if (lowered.indexOf("license") !== -1) return true;
  return false;
}

function scrub(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(scrub(item));
    return out;
  }
  if (!value || typeof value !== "object") return value;
  if (typeof value.lat === "number" && typeof value.lng === "number") return null;
  const out = {};
  for (const key of Object.keys(value)) {
    if (dropKey(key)) continue;
    out[key] = scrub(value[key]);
  }
  return out;
}

function send(res, status, body, headers) {
  if (res.headersSent) return;
  const payload = scrub(body);
  if (typeof res.setHeader === "function") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (headers) {
      for (const name of Object.keys(headers)) res.setHeader(name, headers[name]);
    }
  }
  res.statusCode = status;
  if (typeof res.status === "function") res.status(status);
  if (typeof res.json === "function") res.json(payload);
  else if (typeof res.end === "function") res.end(JSON.stringify(payload));
}

function listBody(nowMs, parsed, total, data, next) {
  return {
    generated_at: new Date(nowMs).toISOString(),
    from: parsed.fromBound.day,
    to: parsed.toBound.day,
    date_field: parsed.dateField,
    total_matches: total,
    returned: data.length,
    limit: parsed.limit,
    next_cursor: next,
    data,
  };
}

function matchRoute(path) {
  if (path === "/health") return { name: "health" };
  if (path === "/openapi.json") return { name: "openapi" };
  if (path === "/trip-requests") return { name: "tripRequests" };
  let match = /^\/trip-requests\/([^/]+)$/.exec(path);
  if (match) return { name: "tripRequest", id: safeDecode(match[1]) };
  if (path === "/awbs") return { name: "awbs" };
  match = /^\/awbs\/([^/]+)$/.exec(path);
  if (match) return { name: "awb", id: safeDecode(match[1]) };
  if (path === "/trips") return { name: "trips" };
  match = /^\/trips\/([^/]+)$/.exec(path);
  if (match) return { name: "trip", id: safeDecode(match[1]) };
  if (path === "/drivers") return { name: "drivers" };
  if (path === "/customers") return { name: "customers" };
  if (path === "/summary") return { name: "summary" };
  return null;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (err) {
    return null;
  }
}

function openApiDocument() {
  const dateParams = [
    { name: "from", in: "query", schema: { type: "string" }, description: "YYYY-MM-DD (America/New_York day) or ISO-8601. Required together with to. Omit both for the last 92 days." },
    { name: "to", in: "query", schema: { type: "string" }, description: "YYYY-MM-DD or ISO-8601, inclusive. The span is at most 92 days." },
    { name: "date_field", in: "query", schema: { type: "string", enum: ["tripDate", "updatedAt", "submittedAt"], default: "tripDate" }, description: "tripDate uses tripRequests.tripDate or trips.date. submittedAt on trip logs uses createdAt." },
    { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
    { name: "cursor", in: "query", schema: { type: "string" }, description: "Opaque next_cursor from the previous page." },
  ];
  const filterParams = [
    { name: "stage", in: "query", schema: { type: "string" }, description: "Comma list: requested, assigned, to_pickup, in_transit, delivered, invoiced, cancelled." },
    { name: "status", in: "query", schema: { type: "string" }, description: "Raw trip-request status." },
    { name: "customer", in: "query", schema: { type: "string" }, description: "Customer name contains." },
    { name: "driver", in: "query", schema: { type: "string" }, description: "Driver name contains, or exact driver uid." },
    { name: "awb", in: "query", schema: { type: "string" }, description: "AWB number; dashes and spaces are ignored." },
    { name: "source", in: "query", schema: { type: "string", enum: ["kope", "guias", "manual"] } },
    { name: "end_customer", in: "query", schema: { type: "string" }, description: "kopeLines endCustomer contains." },
  ];
  return {
    openapi: "3.0.3",
    info: {
      title: "ACK Freight trucking read API",
      version: "1.0.0",
      description:
        "Read-only trip and AWB data for reports. Money is included: quotedAmount (sale), awb pay (cost), profit (sale minus cost when every assigned line has pay), and customer billRate / driver payRate. " +
        "Not returned: passwords, tokens, push tokens, email, file or storage links, GPS coordinates, chats, driver license numbers, or QuickBooks customer ids. " +
        "Trip stage matches the dispatch board: a request uses its least advanced open AWB, and is delivered only when every line is completed. invoiced and cancelled come from the request status. " +
        "Each list or summary call covers at most 92 America/New_York days. AWB lookup uses the awbKeys index; cancelled requests release those keys. " +
        "requestSale and requestProfit repeat on every AWB row of a request — sum sale once per requestId, and sum pay.cost per line.",
    },
    servers: [{ url: "https://us-central1-ack-freight.cloudfunctions.net/readApi" }],
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "Value of the ACK_TRUCKING_READ_API_KEY secret." },
      },
    },
    paths: {
      "/health": {
        get: {
          summary: "Liveness and whether the key is configured",
          responses: { 200: { description: "ok, service, read_only, configured" } },
        },
      },
      "/openapi.json": {
        get: {
          summary: "This document",
          responses: { 200: { description: "OpenAPI 3 document" } },
        },
      },
      "/mcp": {
        post: {
          summary: "Stateless MCP endpoint (Streamable HTTP, JSON-RPC 2.0)",
          description:
            "Tools mirror the GET routes, including sale, cost, profit, and rates. No bearer key unless MCP_REQUIRE_KEY is 1, true, yes, or on. REST routes still require the key.",
          responses: { 200: { description: "JSON-RPC result" }, 401: { description: "Key required and missing" } },
        },
      },
      "/trip-requests": {
        get: {
          security: [{ bearer: [] }],
          summary: "Trip requests in a date window",
          parameters: dateParams.concat(filterParams),
          responses: { 200: { description: "Paginated trip requests, including sale, cost, and profit" } },
        },
      },
      "/trip-requests/{id}": {
        get: {
          security: [{ bearer: [] }],
          summary: "One trip request, its AWB lines, and linked trip logs",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "Trip request" }, 404: { description: "Not found" } },
        },
      },
      "/awbs": {
        get: {
          security: [{ bearer: [] }],
          summary: "One row per AWB line",
          parameters: dateParams.concat(filterParams),
          responses: { 200: { description: "Flat AWB rows with request sale and line cost" } },
        },
      },
      "/awbs/{awb}": {
        get: {
          security: [{ bearer: [] }],
          summary: "Lines and trip logs for one AWB",
          parameters: [{ name: "awb", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "Matching lines and trips" } },
        },
      },
      "/trips": {
        get: {
          security: [{ bearer: [] }],
          summary: "Driver trip logs",
          parameters: dateParams.concat([
            { name: "driver", in: "query", schema: { type: "string" } },
            { name: "awb", in: "query", schema: { type: "string" } },
          ]),
          responses: { 200: { description: "Trip logs. cost is the driver's profile rate applied to that log." } },
        },
      },
      "/trips/{id}": {
        get: {
          security: [{ bearer: [] }],
          summary: "One trip log",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { 200: { description: "Trip log" }, 404: { description: "Not found" } },
        },
      },
      "/drivers": {
        get: {
          security: [{ bearer: [] }],
          summary: "Drivers, pay rates, and pay agreements",
          parameters: [
            { name: "driver", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: { 200: { description: "uid, name, active, onDuty, payRate, payAgreement. No email or tokens." } },
        },
      },
      "/customers": {
        get: {
          security: [{ bearer: [] }],
          summary: "Customers and billing rates",
          parameters: [
            { name: "customer", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "cursor", in: "query", schema: { type: "string" } },
          ],
          responses: { 200: { description: "uid, name, active, billType, billRate. No email or QuickBooks customer id." } },
        },
      },
      "/summary": {
        get: {
          security: [{ bearer: [] }],
          summary: "Counts and sale, cost, profit for a date window",
          parameters: [
            dateParams[0],
            dateParams[1],
            dateParams[2],
          ].concat(filterParams),
          responses: { 200: { description: "Counts by stage, customer, driver, and end customer, plus money totals" } },
        },
      },
    },
  };
}

async function handleTripRequests(db, parsed, nowMs, res) {
  const spec = requestQuery(parsed.dateField);
  const bounds = queryBounds(spec.string, parsed.fromBound, parsed.toBound);
  const docs = await fetchRange(db, "tripRequests", spec.field, bounds.low, bounds.high);
  const matched = docs.filter((doc) => requestMatches(doc, parsed.filters));
  const sorted = sortByField(matched, spec.field);
  const page = paginate(sorted, parsed.limit, parsed.cursor, (doc) => "request:" + doc.id);
  if (page.error) return send(res, 400, { error: "bad_request", detail: page.error });
  const ctx = await loadRequestContext(db, page.slice);
  const data = page.slice.map((doc) => shapeRequest(doc, ctx));
  return send(res, 200, listBody(nowMs, parsed, page.total, data, page.next));
}

async function handleAwbs(db, parsed, nowMs, res) {
  const spec = requestQuery(parsed.dateField);
  const bounds = queryBounds(spec.string, parsed.fromBound, parsed.toBound);
  const docs = await fetchRange(db, "tripRequests", spec.field, bounds.low, bounds.high);
  const rows = [];
  for (const req of docs) {
    const lines = req.awbLines || [];
    for (let i = 0; i < lines.length; i += 1) {
      if (flatLineMatch(req, lines[i], parsed.filters)) rows.push({ request: req, index: i });
    }
  }
  const sorted = sortAwbRows(rows, spec.field);
  const page = paginate(sorted, parsed.limit, parsed.cursor, (row) => "awb:" + row.request.id + ":" + row.index);
  if (page.error) return send(res, 400, { error: "bad_request", detail: page.error });
  const data = await shapeFlat(db, page.slice);
  return send(res, 200, listBody(nowMs, parsed, page.total, data, page.next));
}

async function shapeFlat(db, rows) {
  const requests = [];
  for (const row of rows) {
    if (requests.indexOf(row.request) === -1) requests.push(row.request);
  }
  const ctx = await loadRequestContext(db, requests);
  const shapedById = blankMap();
  for (const req of requests) shapedById[req.id] = shapeRequest(req, ctx);
  const out = [];
  for (const row of rows) {
    const shaped = shapedById[row.request.id];
    out.push(flattenLine(shaped, shaped.awbLines[row.index]));
  }
  return out;
}

async function linkedTripLogs(db, req) {
  const tripIds = [];
  for (const line of req.awbLines || []) {
    if (line && line.tripLogId) tripIds.push(line.tripLogId);
  }
  if (req.tripLogId) tripIds.push(req.tripLogId);
  const trips = await loadDocsById(db, "trips", tripIds);
  const driverIds = [];
  for (const tripId of tripIds) {
    const trip = trips[tripId];
    if (trip && trip.driverId) driverIds.push(trip.driverId);
  }
  const drivers = await loadDocsById(db, "users", driverIds);
  const logs = [];
  const seen = blankMap();
  for (const tripId of tripIds) {
    if (seen[tripId] || !trips[tripId]) continue;
    seen[tripId] = true;
    const trip = trips[tripId];
    logs.push(shapeTrip(trip, trip.driverId ? drivers[trip.driverId] : null));
  }
  return logs;
}

async function handleTripRequest(db, id, res) {
  if (!id) return send(res, 400, { error: "bad_request", detail: "invalid id" });
  const snap = await db.collection("tripRequests").doc(id).get();
  if (!snapExists(snap)) return send(res, 404, { error: "not_found" });
  const req = docData(snap);
  const ctx = await loadRequestContext(db, [req]);
  const shaped = shapeRequest(req, ctx);
  shaped.tripLogs = await linkedTripLogs(db, req);
  return send(res, 200, { data: shaped });
}

async function handleAwb(db, raw, res) {
  if (raw == null) return send(res, 400, { error: "bad_request", detail: "invalid awb" });
  const key = awbKey(raw);
  if (!key) return send(res, 400, { error: "bad_request", detail: "awb is empty" });
  const reqSnap = await db.collection("tripRequests").where("awbKeys", "array-contains", key).get();
  const tripSnap = await db.collection("trips").where("awbKeys", "array-contains", key).get();
  const requests = [];
  for (const doc of reqSnap.docs) requests.push(docData(doc));
  const rows = [];
  for (const req of requests) {
    const lines = req.awbLines || [];
    for (let i = 0; i < lines.length; i += 1) {
      if (awbKey(lines[i] && lines[i].awbNumber) === key) rows.push({ request: req, index: i });
    }
  }
  const lines = await shapeFlat(db, rows);
  const trips = [];
  for (const doc of tripSnap.docs) trips.push(docData(doc));
  const drivers = await loadDocsById(
    db,
    "users",
    trips.map((trip) => trip.driverId)
  );
  return send(res, 200, {
    data: {
      awb: (lines[0] && lines[0].awbNumber) || key,
      awbKey: key,
      lines,
      trips: trips.map((trip) => shapeTrip(trip, trip.driverId ? drivers[trip.driverId] : null)),
    },
  });
}

async function handleTrips(db, parsed, nowMs, res) {
  const spec = tripQuery(parsed.dateField);
  const bounds = queryBounds(spec.string, parsed.fromBound, parsed.toBound);
  const docs = await fetchRange(db, "trips", spec.field, bounds.low, bounds.high);
  const matched = docs.filter((doc) => tripMatches(doc, parsed.filters));
  const sorted = sortByField(matched, spec.field);
  const page = paginate(sorted, parsed.limit, parsed.cursor, (doc) => "trip:" + doc.id);
  if (page.error) return send(res, 400, { error: "bad_request", detail: page.error });
  const drivers = await loadDocsById(
    db,
    "users",
    page.slice.map((doc) => doc.driverId)
  );
  const data = page.slice.map((doc) => shapeTrip(doc, doc.driverId ? drivers[doc.driverId] : null));
  return send(res, 200, listBody(nowMs, parsed, page.total, data, page.next));
}

async function handleTrip(db, id, res) {
  if (!id) return send(res, 400, { error: "bad_request", detail: "invalid id" });
  const snap = await db.collection("trips").doc(id).get();
  if (!snapExists(snap)) return send(res, 404, { error: "not_found" });
  const trip = docData(snap);
  const drivers = await loadDocsById(db, "users", trip.driverId ? [trip.driverId] : []);
  return send(res, 200, { data: shapeTrip(trip, trip.driverId ? drivers[trip.driverId] : null) });
}

async function handlePeople(db, q, res, role, nowMs) {
  const allowed = role === "driver" ? DRIVER_QUERY : CUSTOMER_QUERY;
  const rejected = rejectParams(q, allowed);
  if (rejected) return send(res, 400, { error: "bad_request", detail: rejected });
  const limitParsed = parseLimit(singleParam(q, "limit"));
  if (limitParsed.error) return send(res, 400, { error: "bad_request", detail: limitParsed.error });
  const cursor = decodeCursor(singleParam(q, "cursor"));
  if (cursor && cursor.error) return send(res, 400, { error: "bad_request", detail: "invalid cursor" });
  const snap = await db.collection("users").where("role", "==", role).get();
  let docs = [];
  for (const doc of snap.docs) docs.push(docData(doc));
  const filter = singleParam(q, role === "driver" ? "driver" : "customer");
  if (filter) {
    docs = docs.filter((doc) => doc.id === filter || containsFold(doc.name, filter));
  }
  docs.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")) || cmpDesc(b.id, a.id));
  const page = paginate(docs, limitParsed.limit, cursor, (doc) => role + ":" + doc.id);
  if (page.error) return send(res, 400, { error: "bad_request", detail: page.error });
  let data;
  if (role === "driver") {
    const agreements = await loadDocsById(
      db,
      "driverPayAgreements",
      page.slice.map((doc) => doc.id)
    );
    data = page.slice.map((doc) => shapeDriver(doc, agreements[doc.id]));
  } else {
    data = page.slice.map((doc) => shapeCustomer(doc));
  }
  return send(res, 200, {
    generated_at: new Date(nowMs).toISOString(),
    total_matches: page.total,
    returned: data.length,
    limit: limitParsed.limit,
    next_cursor: page.next,
    data,
  });
}

async function handleSummary(db, parsed, nowMs, res) {
  const spec = requestQuery(parsed.dateField);
  const bounds = queryBounds(spec.string, parsed.fromBound, parsed.toBound);
  const docs = (await fetchRange(db, "tripRequests", spec.field, bounds.low, bounds.high)).filter((doc) =>
    requestMatches(doc, parsed.filters)
  );
  const ctx = await loadRequestContext(db, docs);
  const byStage = emptyStages();
  const byCustomer = blankMap();
  const byDriver = blankMap();
  const byEnd = blankMap();
  const lineStages = emptyStages();
  let lineCount = 0;
  let sale = 0;
  let cost = 0;
  let quoted = 0;
  let unquoted = 0;
  let costComplete = true;
  for (const req of docs) {
    const shaped = shapeRequest(req, ctx);
    byStage[shaped.stage] = (byStage[shaped.stage] || 0) + 1;
    bump(byCustomer, shaped.customerName || "(none)");
    const driverNames = blankMap();
    for (const name of shaped.assignedDriverNames) driverNames[name] = true;
    const endNames = blankMap();
    for (const line of shaped.awbLines) {
      lineCount += 1;
      lineStages[line.stage] = (lineStages[line.stage] || 0) + 1;
      if (line.assignedDriverName) driverNames[line.assignedDriverName] = true;
      if (line.endCustomer) endNames[line.endCustomer] = true;
    }
    const drivers = Object.keys(driverNames);
    for (const name of drivers) bump(byDriver, name);
    const ends = Object.keys(endNames);
    if (ends.length === 0) bump(byEnd, "(none)");
    else for (const name of ends) bump(byEnd, name);
    if (shaped.money.sale == null) unquoted += 1;
    else {
      quoted += 1;
      sale += shaped.money.sale;
    }
    cost += shaped.money.cost || 0;
    if (!shaped.money.cost_complete) costComplete = false;
  }
  sale = round2(sale);
  cost = round2(cost);
  const tripSpec = tripQuery(parsed.dateField);
  const tripBounds = queryBounds(tripSpec.string, parsed.fromBound, parsed.toBound);
  const tripDocs = (await fetchRange(db, "trips", tripSpec.field, tripBounds.low, tripBounds.high)).filter((trip) =>
    tripMatches(trip, parsed.filters)
  );
  return send(res, 200, {
    generated_at: new Date(nowMs).toISOString(),
    from: parsed.fromBound.day,
    to: parsed.toBound.day,
    date_field: parsed.dateField,
    data: {
      trip_requests: {
        total: docs.length,
        by_stage: byStage,
        by_customer: byCustomer,
        by_driver: byDriver,
        by_end_customer: byEnd,
      },
      awb_lines: { total: lineCount, by_stage: lineStages },
      trips: { total: tripDocs.length },
      money: {
        sale,
        cost,
        profit: costComplete ? round2(sale - cost) : null,
        currency: "USD",
        quoted_requests: quoted,
        unquoted_requests: unquoted,
        cost_complete: costComplete,
      },
    },
  });
}

async function dispatch(db, route, q, nowMs, res) {
  if (route.name === "tripRequests" || route.name === "awbs" || route.name === "trips" || route.name === "summary") {
    const allowed =
      route.name === "trips" ? TRIP_QUERY : route.name === "summary" ? SUMMARY_QUERY : TRIP_REQUEST_QUERY;
    const parsed = parseListQuery(q, nowMs, allowed);
    if (parsed.error) return send(res, 400, { error: "bad_request", detail: parsed.error });
    if (route.name === "tripRequests") return handleTripRequests(db, parsed, nowMs, res);
    if (route.name === "awbs") return handleAwbs(db, parsed, nowMs, res);
    if (route.name === "trips") return handleTrips(db, parsed, nowMs, res);
    return handleSummary(db, parsed, nowMs, res);
  }
  if (route.name === "tripRequest") return handleTripRequest(db, route.id, res);
  if (route.name === "awb") return handleAwb(db, route.id, res);
  if (route.name === "trip") return handleTrip(db, route.id, res);
  if (route.name === "drivers") return handlePeople(db, q, res, "driver", nowMs);
  if (route.name === "customers") return handlePeople(db, q, res, "customer", nowMs);
  return send(res, 404, { error: "not_found" });
}

const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function mcpKeyRequired() {
  let raw = "";
  try {
    raw = String(MCP_REQUIRE_KEY.value() || "");
  } catch (err) {
    raw = "";
  }
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function strProp(description, extra) {
  const out = { type: "string", description: description };
  if (extra) {
    for (const key of Object.keys(extra)) out[key] = extra[key];
  }
  return out;
}

const MCP_LIST_PROPS = {
  from: strProp("Start date, YYYY-MM-DD (America/New_York, inclusive) or ISO-8601."),
  to: strProp("End date, YYYY-MM-DD (America/New_York, inclusive) or ISO-8601. Span is at most 92 days."),
  date_field: {
    type: "string",
    enum: ["tripDate", "updatedAt", "submittedAt"],
    description: "Which date from/to apply to. Default tripDate (trips.date on trip logs; submittedAt on trip logs uses createdAt).",
  },
  limit: { type: "integer", minimum: 1, maximum: 200, description: "Rows per page, default 50, max 200." },
  cursor: strProp("next_cursor from the previous page."),
  stage: strProp("Comma list: requested, assigned, to_pickup, in_transit, delivered, invoiced, cancelled."),
  status: strProp("Raw trip-request status. Comma list: submitted, assigned, in_progress, completed, invoiced, cancelled."),
  customer: strProp("Customer name contains."),
  driver: strProp("Driver name contains, or exact driver uid."),
  awb: strProp("AWB number. Dashes and spaces are ignored."),
  source: { type: "string", enum: ["kope", "guias", "manual"], description: "kope import, ACK Guías intake, or typed in by hand." },
  end_customer: strProp("Kope end customer name contains (IVI, Temu, and similar)."),
};

function mcpProps(names) {
  const out = {};
  for (const name of names) out[name] = MCP_LIST_PROPS[name];
  return out;
}

const MCP_DATE_FILTERS = ["from", "to", "date_field", "limit", "cursor", "stage", "status", "customer", "driver", "awb", "source", "end_customer"];
const MCP_SUMMARY_FILTERS = ["from", "to", "date_field", "stage", "status", "customer", "driver", "awb", "source", "end_customer"];
const MCP_TRIP_FILTERS = ["from", "to", "date_field", "limit", "cursor", "driver", "awb"];
const MCP_DRIVER_FILTERS = ["driver", "limit", "cursor"];
const MCP_CUSTOMER_FILTERS = ["customer", "limit", "cursor"];

function mcpAnnotations(title) {
  return {
    title: title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

function mcpTool(name, title, description, properties, required, run) {
  return {
    name: name,
    description: description,
    inputSchema: { type: "object", properties: properties, required: required, additionalProperties: false },
    annotations: mcpAnnotations(title),
    run: run,
  };
}

function badRequest(message) {
  const err = new Error(message);
  err.badRequest = true;
  return err;
}

function queryFrom(args, allowed) {
  const query = {};
  for (const key of allowed) {
    const value = args[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw badRequest(key + " must be a string or number");
    }
    query[key] = String(value);
  }
  return query;
}

function refOf(args) {
  const ref = args && args.ref;
  if (typeof ref !== "string" && typeof ref !== "number") throw badRequest("ref is required");
  const textValue = String(ref).trim();
  if (!textValue) throw badRequest("ref is required");
  return textValue;
}

function captureResponse() {
  return {
    statusCode: 200,
    headersSent: false,
    headersOut: {},
    body: undefined,
    setHeader(name, value) {
      this.headersOut[String(name).toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      this.headersSent = true;
    },
  };
}

async function runRead(db, nowMs, routeName, id, query) {
  const captured = captureResponse();
  await dispatch(db, { name: routeName, id: id }, query || {}, nowMs, captured);
  return captured;
}

function mcpTools(db, nowMs) {
  const refSchema = { ref: strProp("Record id, or an AWB number with or without dashes.") };
  const moneyNote = " Money is included (sale, cost, profit, rates). Passwords, tokens, email, file links, GPS, chats, and license numbers are not.";
  return [
    mcpTool(
      "ack_summary",
      "Summary counts and profit",
      "Counts of trip requests by stage, customer, driver, and end customer for a date window, plus sale, cost, and profit. At most 92 days; omit from/to for the last 92 days in America/New_York." + moneyNote,
      mcpProps(MCP_SUMMARY_FILTERS),
      [],
      (args) => runRead(db, nowMs, "summary", undefined, queryFrom(args, MCP_SUMMARY_FILTERS))
    ),
    mcpTool(
      "ack_trip_requests_list",
      "List trip requests",
      "Trip requests in a date window, newest trip date first, with AWB lines, sale, cost, and profit." + moneyNote,
      mcpProps(MCP_DATE_FILTERS),
      [],
      (args) => runRead(db, nowMs, "tripRequests", undefined, queryFrom(args, MCP_DATE_FILTERS))
    ),
    mcpTool(
      "ack_trip_requests_get",
      "Get one trip request",
      "One trip request by id, with AWB lines, linked trip logs, sale, cost, and profit." + moneyNote,
      refSchema,
      ["ref"],
      (args) => runRead(db, nowMs, "tripRequest", refOf(args), {})
    ),
    mcpTool(
      "ack_awbs_list",
      "List AWB lines",
      "One row per AWB line across trip requests. requestSale and requestProfit repeat on every row of a request: sum sale once per requestId, and sum pay.cost per line." + moneyNote,
      mcpProps(MCP_DATE_FILTERS),
      [],
      (args) => runRead(db, nowMs, "awbs", undefined, queryFrom(args, MCP_DATE_FILTERS))
    ),
    mcpTool(
      "ack_awbs_get",
      "Get one AWB",
      "All lines and trip logs for one AWB. Dashes and spaces are optional. Cancelled requests drop their AWB index, so they are not returned here." + moneyNote,
      refSchema,
      ["ref"],
      (args) => runRead(db, nowMs, "awb", refOf(args), {})
    ),
    mcpTool(
      "ack_trips_list",
      "List trip logs",
      "Driver trip logs. cost is that driver's profile rate applied to the log. paid and invoiced are booleans." + moneyNote,
      mcpProps(MCP_TRIP_FILTERS),
      [],
      (args) => runRead(db, nowMs, "trips", undefined, queryFrom(args, MCP_TRIP_FILTERS))
    ),
    mcpTool(
      "ack_trips_get",
      "Get one trip log",
      "One driver trip log by id, with the profile-rate cost." + moneyNote,
      refSchema,
      ["ref"],
      (args) => runRead(db, nowMs, "trip", refOf(args), {})
    ),
    mcpTool(
      "ack_drivers_list",
      "List drivers",
      "Drivers with uid, name, active, onDuty, pay rate, daily minimum, and pay agreement. No email or tokens." + moneyNote,
      mcpProps(MCP_DRIVER_FILTERS),
      [],
      (args) => runRead(db, nowMs, "drivers", undefined, queryFrom(args, MCP_DRIVER_FILTERS))
    ),
    mcpTool(
      "ack_customers_list",
      "List customers",
      "Customers with uid, name, active, billType, and billRate. No email or QuickBooks customer id." + moneyNote,
      mcpProps(MCP_CUSTOMER_FILTERS),
      [],
      (args) => runRead(db, nowMs, "customers", undefined, queryFrom(args, MCP_CUSTOMER_FILTERS))
    ),
  ];
}

function mcpReply(res, status, body, extra) {
  if (res.headersSent) return;
  if (typeof res.setHeader === "function") {
    res.setHeader("Cache-Control", "no-store");
    for (const name of Object.keys(MCP_CORS)) res.setHeader(name, MCP_CORS[name]);
    if (extra) {
      for (const name of Object.keys(extra)) res.setHeader(name, extra[name]);
    }
    if (body !== undefined) res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.statusCode = status;
  if (typeof res.status === "function") res.status(status);
  if (body === undefined) {
    if (typeof res.end === "function") res.end();
    res.headersSent = true;
    return;
  }
  if (typeof res.json === "function") res.json(body);
  else if (typeof res.end === "function") res.end(JSON.stringify(body));
}

function rpcError(res, id, code, message, status) {
  return mcpReply(res, status || 200, { jsonrpc: "2.0", id: id == null ? null : id, error: { code: code, message: message } });
}

function toolResult(captured) {
  const body = captured && captured.body !== undefined ? captured.body : { error: "internal" };
  const failed = !captured || captured.statusCode >= 400 || (body && body.error);
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: !!failed };
}

async function handleMcpMessage(msg, db, nowMs) {
  const note = !msg || msg.id === undefined || msg.id === null;
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return note ? null : { jsonrpc: "2.0", id: msg && msg.id != null ? msg.id : null, error: { code: -32600, message: "Invalid Request" } };
  }
  if (note) return null;
  const ok = (result) => ({ jsonrpc: "2.0", id: msg.id, result: result });
  if (msg.method === "initialize") {
    const want = msg.params && typeof msg.params.protocolVersion === "string" ? msg.params.protocolVersion : "";
    return ok({
      protocolVersion: MCP_PROTOCOL_VERSIONS.indexOf(want) === -1 ? MCP_PROTOCOL_VERSIONS[0] : want,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "ack-trucking-read-mcp", version: "1.0.0" },
      instructions:
        "Read-only access to ACK Freight trucking data: trip requests, AWB lines, driver trip logs, drivers, customers, and a summary. Amounts are USD. Sale is quotedAmount, cost is driver pay, and profit is sale minus cost when every assigned line has pay. File links, GPS, tokens, and license numbers are not included.",
    });
  }
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") {
    const tools = [];
    for (const tool of mcpTools(db, nowMs)) {
      tools.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      });
    }
    return ok({ tools: tools });
  }
  if (msg.method === "tools/call") {
    const params = msg.params || {};
    const name = params.name;
    const tool = mcpTools(db, nowMs).find((item) => item.name === name);
    if (!tool) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown tool: " + String(name) } };
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const captured = await tool.run(args);
      return ok(toolResult(captured));
    } catch (err) {
      if (err && err.badRequest) {
        return ok({
          content: [{ type: "text", text: JSON.stringify({ error: "bad_request", detail: err.message }) }],
          isError: true,
        });
      }
      console.error("mcp tool failed", name, err && err.message ? err.message : "error");
      return ok({ content: [{ type: "text", text: JSON.stringify({ error: "internal_error" }) }], isError: true });
    }
  }
  return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } };
}

function readMcpBody(req) {
  let body = req && req.body;
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  if (typeof body === "string") {
    if (!body.trim()) throw new Error("empty");
    return JSON.parse(body);
  }
  if (body && typeof body === "object") return body;
  throw new Error("empty");
}

async function handleMcp(req, res, ctx, method) {
  if (method === "OPTIONS") return mcpReply(res, 204);
  if (method !== "POST") {
    if (mcpKeyRequired() && !keysMatch(bearer(req), apiKeyOf(ctx))) {
      return mcpReply(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer", Allow: "POST, OPTIONS" });
    }
    return mcpReply(res, 405, { error: "method_not_allowed", detail: "Stateless MCP server: send JSON-RPC with POST /mcp." }, { Allow: "POST, OPTIONS" });
  }
  if (mcpKeyRequired() && !keysMatch(bearer(req), apiKeyOf(ctx))) {
    return rpcError(res, null, -32001, "Unauthorized", 401);
  }
  let body;
  try {
    body = readMcpBody(req);
  } catch (err) {
    return rpcError(res, null, -32700, "Parse error", 400);
  }
  if (Array.isArray(body)) {
    const replies = [];
    for (const item of body) {
      const reply = await handleMcpMessage(item || {}, ctx.db, ctx.nowMs);
      if (reply) replies.push(reply);
    }
    return replies.length ? mcpReply(res, 200, replies) : mcpReply(res, 202);
  }
  if (!body || typeof body !== "object") return rpcError(res, null, -32600, "Invalid Request", 400);
  const reply = await handleMcpMessage(body, ctx.db, ctx.nowMs);
  return reply ? mcpReply(res, 200, reply) : mcpReply(res, 202);
}

function apiKeyOf(ctx) {
  try {
    return String((ctx.getApiKey && ctx.getApiKey()) || "");
  } catch (err) {
    return "";
  }
}

async function handle(req, res, ctx) {
  const method = String((req && req.method) || "GET").toUpperCase();
  if (requestPath(req) === "/mcp") return handleMcp(req, res, ctx, method);
  if (method !== "GET" && method !== "HEAD") {
    return send(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
  }
  const route = matchRoute(requestPath(req));
  let apiKey = "";
  try {
    apiKey = String(ctx.getApiKey() || "");
  } catch (err) {
    apiKey = "";
  }
  const configured = apiKey.length > 0;
  if (route && route.name === "health") {
    return send(res, 200, {
      ok: true,
      service: "ack-trucking-read-api",
      read_only: true,
      configured,
    });
  }
  if (route && route.name === "openapi") return send(res, 200, openApiDocument());
  if (!configured) return send(res, 503, { error: "api_not_configured" });
  if (!keysMatch(bearer(req), apiKey)) {
    return send(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
  }
  if (!route || (route.id === null && route.name !== "health")) {
    if (route && route.id === null) return send(res, 400, { error: "bad_request", detail: "invalid id" });
    return send(res, 404, { error: "not_found" });
  }
  return dispatch(ctx.db, route, queryMap(req), ctx.nowMs, res);
}

function createReadApi(options) {
  const db = options && options.db;
  const getApiKey = options && options.getApiKey;
  const now = (options && options.now) || (() => Date.now());
  return async function readApi(req, res) {
    try {
      await handle(req, res, { db, getApiKey, nowMs: now() });
    } catch (err) {
      console.error("readApi failed", err && err.message ? err.message : "error");
      send(res, 500, { error: "internal" });
    }
  };
}

function readApiHandler(req, res) {
  const admin = require("firebase-admin");
  return createReadApi({
    db: admin.firestore(),
    getApiKey: () => {
      try {
        return READ_API_KEY.value() || "";
      } catch (err) {
        return "";
      }
    },
  })(req, res);
}

module.exports = {
  READ_API_KEY,
  readApiHandler,
  createReadApi,
  lineStage,
  tripStage,
  effectiveLineStage,
  nyDayBounds,
  formatNyDate,
  defaultDateWindow,
  addCalendarDays,
  publicSource,
  MAX_DAYS,
};
