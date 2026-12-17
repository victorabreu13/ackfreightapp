const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createDispatchApi } = require("../dispatchApi");
const { buildCreateDocument, cargoMoveAllowed, cleanCreateBody, placeToSave } = require("../dispatchWrite");

const KEY = "test-dispatch-write-key-0123456789";
const NOW = 1700000000000;

const fieldValue = {
  arrayUnion(...items) {
    return { _op: "arrayUnion", items };
  },
  delete() {
    return { _op: "delete" };
  },
};

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function applyPatch(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (value && value._op === "delete") {
      if (!key.includes(".")) {
        delete target[key];
        continue;
      }
      const parts = key.split(".");
      let cur = target;
      let missing = false;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]]) {
          missing = true;
          break;
        }
        cur = cur[parts[i]];
      }
      if (!missing) delete cur[parts[parts.length - 1]];
    } else if (value && value._op === "arrayUnion") {
      const arr = Array.isArray(target[key]) ? target[key] : [];
      target[key] = arr.concat(value.items.map(clone));
    } else if (key.includes(".")) {
      const parts = key.split(".");
      let cur = target;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = clone(value);
    } else {
      target[key] = clone(value);
    }
  }
}

function createMemoryDb() {
  const docs = new Map();
  let seq = 0;
  const nextId = () => {
    seq += 1;
    return "mem" + String(seq).padStart(16, "0");
  };
  function ref(col, docId) {
    const docKey = col + "/" + docId;
    return {
      id: docId,
      path: docKey,
      async get() {
        if (!docs.has(docKey)) return { exists: false, id: docId, data: () => undefined, ref: this };
        const snapshot = clone(docs.get(docKey));
        return { exists: true, id: docId, data: () => clone(snapshot), ref: this };
      },
      async set(data) {
        docs.set(docKey, clone(data));
      },
      async update(patch) {
        if (!docs.has(docKey)) throw new Error("not found");
        applyPatch(docs.get(docKey), patch);
      },
      async delete() {
        docs.delete(docKey);
      },
    };
  }
  function matches(data, filters) {
    return filters.every((filter) => {
      const value = data[filter.field];
      if (filter.op === "==") return value === filter.value;
      if (filter.op === "array-contains") return Array.isArray(value) && value.includes(filter.value);
      return false;
    });
  }
  function query(col, filters) {
    return {
      where(field, op, value) {
        return query(col, filters.concat([{ field, op, value }]));
      },
      async get() {
        const found = [];
        for (const [key, data] of docs) {
          if (!key.startsWith(col + "/")) continue;
          const docId = key.slice(col.length + 1);
          if (docId.includes("/")) continue;
          if (!matches(data, filters)) continue;
          const snapshot = clone(data);
          found.push({ id: docId, data: () => clone(snapshot), ref: ref(col, docId) });
        }
        return { empty: found.length === 0, size: found.length, docs: found };
      },
    };
  }
  return {
    docs,
    collection(name) {
      return {
        doc(docId) {
          return ref(name, docId || nextId());
        },
        where(field, op, value) {
          return query(name, [{ field, op, value }]);
        },
        async get() {
          return query(name, []).get();
        },
      };
    },
    async runTransaction(fn) {
      const backup = new Map();
      for (const [key, value] of docs) backup.set(key, clone(value));
      const tx = {
        async get(target) {
          return target.get();
        },
        set(target, data) {
          docs.set(target.path, clone(data));
        },
        update(target, patch) {
          if (!docs.has(target.path)) throw new Error("not found");
          applyPatch(docs.get(target.path), patch);
        },
        delete(target) {
          docs.delete(target.path);
        },
      };
      try {
        return await fn(tx);
      } catch (err) {
        docs.clear();
        for (const [key, value] of backup) docs.set(key, value);
        throw err;
      }
    },
  };
}

function createBucket() {
  const files = new Map();
  return {
    name: "ack-freight.appspot.com",
    files,
    file(filePath) {
      return {
        path: filePath,
        async save(buf, opts) {
          files.set(filePath, { buf: Buffer.from(buf), opts });
        },
        async delete() {
          files.delete(filePath);
        },
      };
    },
  };
}

function harness(key = KEY) {
  const db = createMemoryDb();
  const bucket = createBucket();
  const app = createDispatchApi({
    db,
    bucket,
    fieldValue,
    now: () => NOW,
    getApiKey: () => key,
  });
  return { db, bucket, app };
}

async function call(app, { method = "GET", path, body, token = KEY, rawBody, type, auth = true }) {
  const headers = {};
  if (auth) headers.authorization = "Bearer " + token;
  if (type) headers["content-type"] = type;
  else if (body) headers["content-type"] = "application/json";
  const res = {
    statusCode: 0,
    headers: {},
    body: undefined,
    headersSent: false,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      return this;
    },
  };
  const req = {
    method,
    path,
    url: path,
    headers,
    body,
    rawBody,
    get(name) {
      return this.headers[String(name).toLowerCase()] || "";
    },
  };
  await app(req, res);
  return res;
}

async function seed(db) {
  await db.collection("users").doc("cust1").set({
    uid: "cust1",
    name: "IVI Logistics",
    email: "ops@ivi.com",
    role: "customer",
    billType: "perTrip",
    billRate: 125,
    pushToken: "cust-push-secret",
  });
  await db.collection("users").doc("drv1").set({
    uid: "drv1",
    name: "Ada Driver",
    email: "ada@ack.com",
    role: "driver",
    active: true,
    pushToken: "drv-push-secret",
  });
  await db.collection("users").doc("drv2").set({
    uid: "drv2",
    name: "Bea Driver",
    email: "bea@ack.com",
    role: "driver",
    active: true,
    pushToken: "bea-push-secret",
  });
  await db.collection("users").doc("off").set({
    uid: "off",
    name: "Old Driver",
    email: "old@ack.com",
    role: "driver",
    active: false,
    pushToken: "old-push-secret",
  });
}

function createBody(extra = {}) {
  return {
    customer_id: "cust1",
    trip_date: "2026-12-18",
    pickup_time: "09:30",
    from: "Atlas Air",
    to: "123 Warehouse Rd",
    person_requesting: "Andres",
    notes: "Call on arrival",
    awb_lines: [{ awb: "729-95818844", type: "PMC", pcs: 2, kg: 450 }],
    ...extra,
  };
}

const uiLine = {
  awbNumber: "729-95818844",
  qtyPieces: 2,
  type: "PMC",
  kilograms: 450,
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

describe("dispatch write shapes", () => {
  it("builds the same document the Create Trip Request screen writes", () => {
    const cleaned = cleanCreateBody(createBody());
    assert.equal(cleaned.ok, true);
    const doc = buildCreateDocument(
      cleaned.value,
      { id: "cust1", name: "IVI Logistics", email: "ops@ivi.com" },
      {},
      NOW
    );
    assert.deepEqual(doc, {
      customerId: "cust1",
      customerName: "IVI Logistics",
      customerEmail: "ops@ivi.com",
      submittedAt: NOW,
      status: "submitted",
      assignedDriverIds: [],
      assignedDriverNames: [],
      tripDate: "2026-12-18",
      from: "Atlas Air",
      pickupTime: "09:30",
      to: "123 Warehouse Rd",
      personRequesting: "Andres",
      notes: "Call on arrival",
      awbLines: [uiLine],
      importFeeFiles: [],
      createdAt: NOW,
      updatedAt: NOW,
      awbKeys: ["72995818844"],
    });
    assert.equal(Object.prototype.hasOwnProperty.call(doc.awbLines[0], "notes"), false);
    assert.equal(placeToSave("Atlas Air"), null);
    assert.deepEqual(placeToSave("123 Warehouse Rd"), { key: "123warehouserd", name: "123 Warehouse Rd" });
  });

  it("refuses a backward cargo status unless asked, and never clears", () => {
    assert.equal(cargoMoveAllowed("", "departed", true).ok, true);
    assert.equal(cargoMoveAllowed("arrived", "departed", true).error, "backward_status");
    assert.equal(cargoMoveAllowed("arrived", "departed", false).ok, true);
    assert.equal(cargoMoveAllowed("arrived", "arrived", true).changed, false);
    assert.equal(cargoMoveAllowed("departed", "ready_for_pickup", true).ok, true);
  });
});

describe("dispatchApi", () => {
  it("has no customer-notification path in its source", () => {
    const apiSrc = fs.readFileSync(path.join(__dirname, "../dispatchApi.js"), "utf8");
    const writeSrc = fs.readFileSync(path.join(__dirname, "../dispatchWrite.js"), "utf8");
    const indexSrc = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
    const banned = /\bsendMail\b|nodemailer|exp\.host|notifyCustomer|buildTransporter|updateTripDetails|GMAIL_/;
    assert.equal(banned.test(apiSrc), false);
    assert.equal(banned.test(writeSrc), false);
    assert.match(apiSrc, /defineSecret\("ACK_DISPATCH_WRITE_API_KEY"\)/);
    assert.match(indexSrc, /exports\.dispatchApi = onRequest/);
    assert.match(indexSrc, /secrets: \[DISPATCH_WRITE_API_KEY\]/);
    assert.match(indexSrc, /exports\.onTripRequestCreated/);
    assert.match(indexSrc, /defineSecret\("GMAIL_USER"\)/);
  });

  it("serves health and openapi without a key, and locks everything else", async () => {
    const { app } = harness();
    const health = await call(app, { path: "/health", auth: false });
    assert.equal(health.statusCode, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.customer_notify, false);
    assert.equal(health.body.configured, true);
    const spec = await call(app, { path: "/openapi.json", auth: false });
    assert.equal(spec.statusCode, 200);
    assert.equal(spec.body.openapi, "3.0.3");
    assert.match(JSON.stringify(spec.body), /ACK_DISPATCH_WRITE_API_KEY/);

    const missing = await call(app, { method: "POST", path: "/requests", body: createBody(), auth: false });
    assert.equal(missing.statusCode, 401);
    const wrong = await call(app, { method: "GET", path: "/customers", token: "nope" });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.body.error, "unauthorized");

    const closed = harness("");
    const down = await call(closed.app, { path: "/requests?date=2026-12-18" });
    assert.equal(down.statusCode, 503);
    assert.equal(down.body.error, "api_not_configured");
    const stillUp = await call(closed.app, { path: "/health", auth: false });
    assert.equal(stillUp.statusCode, 200);
    assert.equal(stillUp.body.configured, false);
  });

  it("creates a UI-shaped request, saves a new place, and does not notify the customer", async () => {
    const { db, app } = harness();
    await seed(db);
    const created = await call(app, {
      method: "POST",
      path: "/requests",
      body: createBody({
        awb_lines: [{ awb: "729-95818844", type: "pmc", pcs: 2, kg: 450, driver_id: "drv1", notes: "Do not stack" }],
      }),
    });
    assert.equal(created.statusCode, 200);
    assert.equal(created.body.customer_notified, false);
    assert.equal(created.body.driver_push, true);
    assert.deepEqual(created.body.triggers, ["onTripRequestCreated"]);
    assert.deepEqual(created.body.places_saved, ["123 Warehouse Rd"]);
    const stored = (await db.collection("tripRequests").doc(created.body.id).get()).data();
    assert.equal(stored.customerEmail, "ops@ivi.com");
    assert.equal(stored.quotedAmount, undefined);
    assert.equal(stored.awbLines[0].assignedDriverId, "drv1");
    assert.equal(stored.awbLines[0].assignedDriverName, "Ada Driver");
    assert.equal(stored.awbLines[0].status, "assigned");
    assert.equal(stored.awbLines[0].notes, "Do not stack");
    assert.equal(stored.status, "assigned");
    assert.deepEqual(stored.assignedDriverIds, ["drv1"]);
    assert.deepEqual(stored.awbKeys, ["72995818844"]);
    const place = (await db.collection("places").doc("123warehouserd").get()).data();
    assert.equal(place.name, "123 Warehouse Rd");
    assert.equal(place.createdBy, "dispatch-api");
    assert.equal((await db.collection("places").doc("atlasair").get()).exists, false);
    const audits = (await db.collection("apiAuditLog").get()).docs;
    assert.equal(audits.length, 1);
    assert.equal(audits[0].data().who, "dispatch-api");
    assert.equal(audits[0].data().what, "create_request");
    const text = JSON.stringify(created.body);
    assert.equal(text.includes("cust-push-secret"), false);
    assert.equal(text.includes("drv-push-secret"), false);
    assert.equal(text.includes(KEY), false);
  });

  it("refuses a duplicate AWB, an 11th line, and the last remaining line", async () => {
    const { db, app } = harness();
    await seed(db);
    await db.collection("tripRequests").doc("cancelled-old").set({
      status: "cancelled",
      awbKeys: ["72995818844"],
      awbLines: [{ awbNumber: "729-95818844" }],
      tripDate: "2026-12-01",
    });
    const first = await call(app, { method: "POST", path: "/requests", body: createBody() });
    assert.equal(first.statusCode, 200);
    const again = await call(app, {
      method: "POST",
      path: "/requests",
      body: createBody({ awb_lines: [{ awb: "729 95818844", type: "Loose", pcs: 1, kg: 10 }] }),
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.body.error, "awb_in_use");
    assert.deepEqual(again.body.requests, [first.body.id]);

    const lines = Array.from({ length: 11 }, (_, i) => ({
      awb: "100-000000" + String(i).padStart(2, "0"),
      type: "Loose",
      pcs: 1,
      kg: 5,
    }));
    const tooMany = await call(app, { method: "POST", path: "/requests", body: createBody({ awb_lines: lines }) });
    assert.equal(tooMany.statusCode, 400);
    assert.equal(tooMany.body.error, "awb_limit");

    const ten = lines.slice(0, 10);
    const full = await call(app, {
      method: "POST",
      path: "/requests",
      body: createBody({ awb_lines: ten, to: "Atlas Air" }),
    });
    assert.equal(full.statusCode, 200);
    const eleventh = await call(app, {
      method: "POST",
      path: `/requests/${full.body.id}/lines`,
      body: { awb: "100-99999999", type: "PMC", pcs: 1, kg: 9 },
    });
    assert.equal(eleventh.statusCode, 400);
    assert.equal(eleventh.body.error, "awb_limit");

    const only = await call(app, { method: "DELETE", path: `/requests/${first.body.id}/lines/0` });
    assert.equal(only.statusCode, 409);
    assert.equal(only.body.error, "last_line");
    const added = await call(app, {
      method: "POST",
      path: `/requests/${first.body.id}/lines`,
      body: { awb: "176-12345675", type: "Loose", pcs: 4, kg: 80 },
    });
    assert.equal(added.statusCode, 200);
    assert.equal(added.body.request.lines.length, 2);
    assert.equal(added.body.customer_notified, false);
    const removed = await call(app, { method: "DELETE", path: `/requests/${first.body.id}/lines/1` });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.body.request.lines.length, 1);
    const stuck = await call(app, { method: "DELETE", path: `/requests/${first.body.id}/lines/0` });
    assert.equal(stuck.statusCode, 409);
    assert.equal(stuck.body.error, "last_line");
  });

  it("refuses backward cargo status, a filled slot, and any customer notify flag", async () => {
    const { db, bucket, app } = harness();
    await seed(db);
    const created = await call(app, { method: "POST", path: "/requests", body: createBody() });
    const id = created.body.id;
    const departed = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "Departed" },
    });
    assert.equal(departed.statusCode, 200);
    assert.equal(departed.body.request.lines[0].cargo_status.status, "departed");
    assert.equal(departed.body.request.lines[0].cargo_status.by, "dispatch-api");
    const back = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "departed" },
    });
    assert.equal(back.body.changed, false);
    const ready = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "ready_for_pickup" },
    });
    assert.equal(ready.statusCode, 200);
    assert.equal(ready.body.driver_push, false);
    const assigned = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/driver`,
      body: { driver_id: "drv1" },
    });
    assert.equal(assigned.statusCode, 200);
    const readyAgain = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "in_route", reject_backward: false },
    });
    assert.equal(readyAgain.statusCode, 200);
    const forward = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "Ready for pick up" },
    });
    assert.equal(forward.statusCode, 200);
    assert.equal(forward.body.driver_push, true);
    assert.deepEqual(forward.body.triggers, ["onCargoReadyForPickup"]);
    const storedCargo = (await db.collection("tripRequests").doc(id).get()).data().cargoStatus["72995818844"];
    assert.deepEqual(storedCargo, { status: "ready_for_pickup", updatedAt: NOW, byName: "dispatch-api" });
    const backward = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "arrived" },
    });
    assert.equal(backward.statusCode, 409);
    assert.equal(backward.body.error, "backward_status");
    const clear = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/cargo-status`,
      body: { status: "" },
    });
    assert.equal(clear.statusCode, 400);

    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF");
    const upload = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/documents/awb`,
      body: { filename: "mawb.pdf", content_base64: pdf.toString("base64") },
    });
    assert.equal(upload.statusCode, 200);
    assert.equal(upload.body.document.filled, true);
    assert.equal(upload.body.document.name, "mawb.pdf");
    const afterUpload = (await db.collection("tripRequests").doc(id).get()).data();
    assert.match(afterUpload.awbLines[0].awbFile.url, /^https:\/\/firebasestorage\.googleapis\.com\//);
    assert.match(afterUpload.awbLines[0].awbFile.url, /tripRequestDocs%2Fcust1%2F/);
    assert.equal(JSON.stringify(upload.body).includes("firebasestorage"), false);
    assert.equal(bucket.files.size, 1);
    const blocked = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/documents/awb`,
      body: { filename: "other.pdf", content_base64: pdf.toString("base64") },
    });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.error, "slot_filled");
    assert.equal((await db.collection("tripRequests").doc(id).get()).data().awbLines[0].awbFile.name, "mawb.pdf");
    assert.equal(bucket.files.size, 1);
    const replaced = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/documents/do`,
      body: { filename: "ticket.pdf", content_base64: pdf.toString("base64"), replace: false },
    });
    assert.equal(replaced.statusCode, 200);
    const swap = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/documents/do`,
      body: { filename: "ticket-2.pdf", content_base64: pdf.toString("base64"), replace: true },
    });
    assert.equal(swap.statusCode, 200);
    assert.equal(swap.body.replaced, true);
    assert.equal((await db.collection("tripRequests").doc(id).get()).data().awbLines[0].doFile.name, "ticket-2.pdf");

    const boundary = "----acktest";
    const raw = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="replace"\r\n\r\ntrue\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="loa.pdf"\r\nContent-Type: application/pdf\r\n\r\n`
      ),
      pdf,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const multi = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/documents/loa`,
      rawBody: raw,
      type: `multipart/form-data; boundary=${boundary}`,
    });
    assert.equal(multi.statusCode, 200);
    assert.equal(multi.body.document.name, "loa.pdf");
    assert.equal((await db.collection("tripRequests").doc(id).get()).data().awbLines[0].loaFile.name, "loa.pdf");

    const before = (await db.collection("apiAuditLog").get()).docs.length;
    const notify = await call(app, {
      method: "PATCH",
      path: `/requests/${id}`,
      body: { notes: "nope", notify_customer: true },
    });
    assert.equal(notify.statusCode, 400);
    assert.equal(notify.body.error, "customer_notify_forbidden");
    assert.equal((await db.collection("apiAuditLog").get()).docs.length, before);
    const nested = await call(app, {
      method: "POST",
      path: "/requests",
      body: createBody({ awb_lines: [{ awb: "016-11111111", type: "Loose", pcs: 1, kg: 1, save_and_notify: true }] }),
    });
    assert.equal(nested.statusCode, 400);
    assert.equal(nested.body.error, "customer_notify_forbidden");
  });

  it("edits the header only when asked, and still does not email the customer", async () => {
    const { db, app } = harness();
    await seed(db);
    const created = await call(app, { method: "POST", path: "/requests", body: createBody() });
    const id = created.body.id;
    const blocked = await call(app, {
      method: "PATCH",
      path: `/requests/${id}`,
      body: { trip_date: "2026-12-19" },
    });
    assert.equal(blocked.statusCode, 400);
    assert.equal(blocked.body.error, "header_edit_forbidden");
    assert.equal((await db.collection("tripRequests").doc(id).get()).data().tripDate, "2026-12-18");
    const saved = await call(app, {
      method: "PATCH",
      path: `/requests/${id}`,
      body: { allow_header_edit: true, trip_date: "2026-12-19", pickup_time: "14:00", from: "New Dock 4" },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.body.customer_notified, false);
    const doc = (await db.collection("tripRequests").doc(id).get()).data();
    assert.equal(doc.tripDate, "2026-12-19");
    assert.equal(doc.pickupTime, "14:00");
    assert.equal(doc.from, "New Dock 4");
    assert.equal(doc.to, "123 Warehouse Rd");
    assert.equal(doc.adminEdits.length, 1);
    assert.equal(doc.adminEdits[0].by, "dispatch-api");
    assert.equal(doc.adminEdits[0].changes.some((change) => change.field === "Date"), true);
    const gone = await call(app, { method: "DELETE", path: `/requests/${id}` });
    assert.equal(gone.statusCode, 405);
    assert.equal(gone.body.error, "request_delete_forbidden");
    assert.equal((await db.collection("tripRequests").doc(id).get()).exists, true);
  });

  it("assigns a driver with the same line write the screen uses, and reads the request back", async () => {
    const { db, app } = harness();
    await seed(db);
    const created = await call(app, { method: "POST", path: "/requests", body: createBody() });
    const id = created.body.id;
    const assigned = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/driver`,
      body: { driver_id: "drv1" },
    });
    assert.equal(assigned.statusCode, 200);
    assert.equal(assigned.body.driver_push, true);
    assert.deepEqual(assigned.body.triggers, ["onTripRequestAssigned", "onTripRequestDriverPay"]);
    assert.equal(assigned.body.customer_notified, false);
    let doc = (await db.collection("tripRequests").doc(id).get()).data();
    assert.equal(doc.awbLines[0].status, "assigned");
    assert.equal(doc.awbLines[0].assignedDriverName, "Ada Driver");
    assert.deepEqual(doc.assignedDriverIds, ["drv1"]);
    assert.equal(doc.status, "assigned");

    doc.awbLines[0].status = "in_progress";
    doc.driverLocations = { drv1: { lat: 25.8, lng: -80.3, updatedAt: 1 } };
    doc.status = "in_progress";
    await db.collection("tripRequests").doc(id).set(doc);
    const swapped = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/driver`,
      body: { driver_id: "drv2" },
    });
    assert.equal(swapped.statusCode, 200);
    assert.equal(swapped.body.driver_push, true);
    assert.equal(swapped.body.location_cleared, true);
    doc = (await db.collection("tripRequests").doc(id).get()).data();
    assert.equal(doc.awbLines[0].status, "assigned");
    assert.equal(doc.awbLines[0].assignedDriverId, "drv2");
    assert.equal(doc.driverLocations.drv1, undefined);

    const inactive = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/driver`,
      body: { driver_id: "off" },
    });
    assert.equal(inactive.statusCode, 409);

    doc.awbLines[0].status = "completed";
    doc.awbLines[0].tripLogId = "trip1";
    doc.awbLines[0].assignedDriverId = "drv2";
    doc.awbLines[0].assignedDriverName = "Bea Driver";
    doc.status = "completed";
    await db.collection("tripRequests").doc(id).set(doc);
    await db.collection("trips").doc("trip1").set({
      driverId: "drv2",
      driverName: "Bea Driver",
      driverEmail: "bea@ack.com",
      paid: false,
      awbNumber: "729-95818844",
    });
    const moved = await call(app, {
      method: "POST",
      path: `/requests/${id}/lines/0/driver`,
      body: { driver_id: "drv1" },
    });
    assert.equal(moved.statusCode, 200);
    assert.equal(moved.body.driver_push, false);
    assert.deepEqual(moved.body.side_effects, ["trip_log_moved", "pay_record_moved"]);
    doc = (await db.collection("tripRequests").doc(id).get()).data();
    assert.equal(doc.awbLines[0].status, "completed");
    assert.equal(doc.awbLines[0].assignedDriverId, "drv1");
    const trip = (await db.collection("trips").doc("trip1").get()).data();
    assert.equal(trip.driverId, "drv1");
    assert.equal(trip.driverName, "Ada Driver");
    const pay = (await db.collection("awbPay").doc(id + "_0").get()).data();
    assert.equal(pay.locked, true);
    assert.equal(pay.driverId, "drv1");

    const found = await call(app, { path: "/requests?awb=729%2095818844&date=2026-12-18" });
    assert.equal(found.statusCode, 200);
    assert.equal(found.body.requests[0].id, id);
    const people = await call(app, { path: "/drivers?q=ada" });
    assert.equal(people.body.drivers.length, 1);
    assert.equal(people.body.drivers[0].id, "drv1");
    assert.equal(JSON.stringify(people.body).includes("drv-push-secret"), false);
    const customers = await call(app, { path: "/customers?q=ivi" });
    assert.equal(customers.body.customers[0].email, "ops@ivi.com");
    assert.equal(JSON.stringify(customers.body).includes("cust-push-secret"), false);
    const places = await call(app, { path: "/places?q=atlas" });
    assert.equal(places.body.places.some((place) => place.name === "Atlas Air"), true);
    const read = await call(app, { path: `/requests/${id}` });
    assert.equal(read.body.request.lines[0].driver.id, "drv1");
    assert.equal(read.body.request.lines[0].line_status, "completed");
    assert.equal(JSON.stringify(read.body).includes("firebasestorage"), false);
    assert.equal(JSON.stringify(read.body).includes("cust-push-secret"), false);
  });

  it("updates pieces, weight, and type, and shifts pay records when a line is removed", async () => {
    const { db, app } = harness();
    await seed(db);
    const created = await call(app, { method: "POST", path: "/requests", body: createBody() });
    const id = created.body.id;
    await call(app, {
      method: "POST",
      path: `/requests/${id}/lines`,
      body: { awb: "176-12345675", type: "Loose", pcs: 4, kg: 80, notes: "second" },
    });
    const edited = await call(app, {
      method: "PATCH",
      path: `/requests/${id}/lines/0`,
      body: { pcs: 3, kg: 500.5, type: "Loose", notes: "Net weight" },
    });
    assert.equal(edited.statusCode, 200);
    assert.equal(edited.body.customer_notified, false);
    const doc = (await db.collection("tripRequests").doc(id).get()).data();
    assert.equal(doc.awbLines[0].qtyPieces, 3);
    assert.equal(doc.awbLines[0].kilograms, 500.5);
    assert.equal(doc.awbLines[0].type, "Loose");
    assert.equal(doc.awbLines[0].notes, "Net weight");
    assert.equal(doc.quoteStatus, "quoted");
    assert.equal(doc.quotedAmount, 125);

    await db.collection("awbPay").doc(id + "_0").set({ awbIndex: 0, amount: 10, requestId: id });
    await db.collection("awbPay").doc(id + "_1").set({ awbIndex: 1, amount: 20, requestId: id });
    const removed = await call(app, { method: "DELETE", path: `/requests/${id}/lines/0` });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.body.request.lines[0].awb, "176-12345675");
    assert.equal((await db.collection("awbPay").doc(id + "_1").get()).exists, false);
    const shifted = (await db.collection("awbPay").doc(id + "_0").get()).data();
    assert.equal(shifted.amount, 20);
    assert.equal(shifted.awbIndex, 0);
  });
});
