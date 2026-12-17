const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  createReadApi,
  lineStage,
  tripStage,
  nyDayBounds,
  formatNyDate,
  defaultDateWindow,
  addCalendarDays,
  MAX_DAYS,
} = require("../readApi");

const KEY = "test-key-should-not-leak";
const NOW = Date.parse("2026-06-15T16:00:00Z");

const LEAKS = [
  "LEAK_EMAIL_9f3a@example.com",
  "LEAK_DRIVER_EMAIL@example.com",
  "LEAK_PUSH_TOKEN_abc",
  "LEAK_PASSWORD_xyz",
  "LEAK_LICENSE_D999",
  "LEAK_QB_CUST",
  "LEAK_FILE_awb.pdf",
  "storage.leak.example",
  "LEAK_BYNAME",
  "LEAK_CHAT_hello",
  "LEAK_CHAT_COLLECTION",
  "LEAK_NOTES_TAIL",
  "LEAK_GROUP_NOTES",
  "LEAK_AGREEMENT_TOKEN",
  "LEAK_ADMIN_UID",
  "LEAK_ADMIN_NAME",
  "25.761681",
  "-80.191788",
  "0.424242",
  "999.99",
  KEY,
];

const FORBIDDEN_KEYS = new Set([
  "email",
  "customeremail",
  "driveremail",
  "pushtoken",
  "password",
  "pass",
  "token",
  "idtoken",
  "refreshtoken",
  "accesstoken",
  "apikey",
  "secret",
  "authorization",
  "quickbookscustomerid",
  "signaturestrokes",
  "driverlocations",
  "startedlocation",
  "pickeduplocation",
  "completedlocation",
  "locationtrails",
  "awbfile",
  "loafile",
  "dofile",
  "importfeefiles",
  "prooffiles",
  "signature",
  "license",
  "licensenumber",
  "driverlicense",
  "dlnumber",
  "lat",
  "lng",
  "latitude",
  "longitude",
]);

function createMockDb(data) {
  const writes = [];
  function rejectWrite(op) {
    writes.push(op);
    throw new Error("write attempted: " + op);
  }
  function snapshot(id, doc, exists) {
    return {
      id,
      exists,
      data() {
        return exists ? doc : undefined;
      },
    };
  }
  function matches(doc, filters) {
    for (const filter of filters) {
      const value = doc[filter.field];
      if (filter.op === "==") {
        if (value !== filter.value) return false;
      } else if (filter.op === ">=") {
        if (value == null || value < filter.value) return false;
      } else if (filter.op === "<=") {
        if (value == null || value > filter.value) return false;
      } else if (filter.op === "array-contains") {
        if (!Array.isArray(value) || value.indexOf(filter.value) === -1) return false;
      } else {
        throw new Error("unsupported op " + filter.op);
      }
    }
    return true;
  }
  function collection(name) {
    const rows = data[name] || [];
    return {
      doc(id) {
        return {
          id,
          get: async () => {
            const found = rows.find((row) => row.id === id);
            return snapshot(id, found, !!found);
          },
          set: () => rejectWrite("set"),
          update: () => rejectWrite("update"),
          delete: () => rejectWrite("delete"),
        };
      },
      where(field, op, value) {
        const filters = [{ field, op, value }];
        const query = {
          where(field2, op2, value2) {
            filters.push({ field: field2, op: op2, value: value2 });
            return query;
          },
          get: async () => {
            const docs = rows.filter((row) => matches(row, filters)).map((row) => snapshot(row.id, row, true));
            return { docs, empty: docs.length === 0, size: docs.length };
          },
        };
        return query;
      },
      add: () => rejectWrite("add"),
    };
  }
  return {
    writes,
    collection,
    getAll: async (...refs) => {
      const snaps = [];
      for (const ref of refs) snaps.push(await ref.get());
      return snaps;
    },
    batch: () => rejectWrite("batch"),
    runTransaction: () => rejectWrite("runTransaction"),
  };
}

function handlerFor(db, key = KEY, now = NOW) {
  return createReadApi({
    db,
    getApiKey: () => key,
    now: () => now,
  });
}

async function call(handler, opts = {}) {
  const headers = {};
  if (opts.authorization != null) headers.authorization = opts.authorization;
  else if (opts.key != null) headers.authorization = "Bearer " + opts.key;
  const path = opts.path || "/health";
  const req = {
    method: opts.method || "GET",
    path: opts.path === undefined ? path : opts.path,
    url: opts.url || path,
    headers,
    query: opts.query === undefined ? {} : opts.query,
    body: opts.body,
    get(name) {
      return this.headers[String(name).toLowerCase()] || "";
    },
  };
  const res = {
    statusCode: 0,
    headersSent: false,
    headersOut: {},
    body: undefined,
    setHeader(keyName, value) {
      this.headersOut[String(keyName).toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      this.headersSent = true;
    },
    end() {
      this.headersSent = true;
    },
  };
  await handler(req, res);
  return res;
}

function assertNoStore(res) {
  assert.equal(res.headersOut["cache-control"], "no-store");
  assert.match(res.headersOut["content-type"], /application\/json/);
}

function forbiddenKey(key) {
  const lowered = String(key).toLowerCase();
  if (FORBIDDEN_KEYS.has(lowered)) return true;
  if (lowered.endsWith("token") || lowered.endsWith("password") || lowered.endsWith("secret")) return true;
  if (lowered.indexOf("license") !== -1) return true;
  return false;
}

function assertPublic(value, where) {
  const text = JSON.stringify(value);
  for (const leak of LEAKS) {
    assert.equal(text.indexOf(leak), -1, where + " leaked " + leak);
  }
  const problems = [];
  function walk(node, nodePath) {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, nodePath + "[" + index + "]"));
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const key of Object.keys(node)) {
      if (key === "url") {
        const url = node[key];
        if (typeof url !== "string" || url.indexOf("https://us-central1-ack-freight.cloudfunctions.net/readApi") !== 0) {
          problems.push(nodePath + ".url");
        }
      } else if (forbiddenKey(key)) {
        problems.push(nodePath + "." + key);
      }
      walk(node[key], nodePath + "." + key);
    }
  }
  walk(value, where || "$");
  assert.deepEqual(problems, []);
}

function richDb() {
  const notes = "hello " + "x".repeat(500) + "LEAK_NOTES_TAIL";
  return createMockDb({
    users: [
      {
        id: "d1",
        role: "driver",
        name: "Sam Driver",
        email: "LEAK_EMAIL_9f3a@example.com",
        pushToken: "LEAK_PUSH_TOKEN_abc",
        password: "LEAK_PASSWORD_xyz",
        licenseNumber: "LEAK_LICENSE_D999",
        payType: "perTrip",
        payRate: 18.5,
        dailyMinPay: 100,
        dailyMinPayFrom: "2026-01-01",
        onDuty: true,
        active: true,
      },
      {
        id: "d2",
        role: "driver",
        name: "Off Driver",
        email: "LEAK_EMAIL_9f3a@example.com",
        active: false,
        onDuty: false,
        payType: "perKilogram",
        payRate: 5,
      },
      {
        id: "c1",
        role: "customer",
        name: "Acme Freight",
        email: "LEAK_EMAIL_9f3a@example.com",
        pushToken: "LEAK_PUSH_TOKEN_abc",
        billType: "perTrip",
        billRate: 77.25,
        quickbooksCustomerId: "LEAK_QB_CUST",
        active: true,
      },
      {
        id: "c2",
        role: "customer",
        name: "Beta Logistics",
        email: "LEAK_EMAIL_9f3a@example.com",
        billType: "perKilogram",
        billRate: 3.5,
        active: true,
      },
      {
        id: "admin1",
        role: "admin",
        name: "Hidden Admin",
        email: "LEAK_EMAIL_9f3a@example.com",
        password: "LEAK_PASSWORD_xyz",
        payRate: 999.99,
      },
    ],
    driverPayAgreements: [
      {
        id: "d1",
        percentOfQuote: 40,
        base: 10,
        apiKey: "LEAK_AGREEMENT_TOKEN",
        updatedByUid: "LEAK_ADMIN_UID",
      },
    ],
    awbPay: [
      {
        id: "rPay_0",
        amount: 40.25,
        waitAmount: 2.5,
        adjustment: { amount: 1.25, reason: "wait", at: 10, byUid: "LEAK_ADMIN_UID", byName: "LEAK_ADMIN_NAME" },
        breakdown: [{ label: "Base", amount: 40.25 }],
        status: "quoted",
        source: "rule",
        origin: { lat: 25.761681, lng: -80.191788 },
        destination: { lat: 25.761681, lng: -80.191788 },
        apiKey: "LEAK_AGREEMENT_TOKEN",
      },
    ],
    awbPayOverrides: [
      {
        id: "rPay_0",
        amount: 40.25,
        reason: "dispatch",
        byUid: "LEAK_ADMIN_UID",
        byName: "LEAK_ADMIN_NAME",
      },
    ],
    tripRequests: [
      {
        id: "rPay",
        customerId: "c1",
        customerName: "Acme Freight",
        customerEmail: "LEAK_EMAIL_9f3a@example.com",
        personRequesting: "Pat",
        tripDate: "2026-06-02",
        pickupTime: "09:00",
        from: "MIA cargo",
        to: "Medley",
        status: "invoiced",
        submittedAt: 1717300000000,
        createdAt: 1717300000000,
        updatedAt: 1717300001000,
        assignedDriverIds: ["d1"],
        assignedDriverNames: ["Sam Driver"],
        source: "kope-feed",
        kopeGroup: { key: "g1", tripDate: "2026-06-02", from: "MIA", notes: "LEAK_GROUP_NOTES" },
        notes,
        invoicedAt: Date.parse("2026-06-02T16:00:00Z"),
        quotedAmount: 1234.56,
        quoteStatus: "quoted",
        quoteBasis: "perTrip",
        quickbooksInvoiceId: "QB_INV_555",
        awbKeys: ["111222"],
        awbLines: [
          {
            awbNumber: "111-222",
            qtyPieces: 2,
            type: "AKE",
            kilograms: 10,
            lengthIn: 1,
            widthIn: 2,
            heightIn: 3,
            hazmat: false,
            priority: "Normal",
            assignedDriverId: "d1",
            assignedDriverName: "Sam Driver",
            status: "completed",
            tripLogId: "t1",
            awbFile: { url: "https://storage.leak.example/awb-9f3a.pdf", name: "LEAK_FILE_awb.pdf" },
            loaFile: null,
            doFile: null,
            startedLocation: { lat: 25.761681, lng: -80.191788 },
            pickedUpLocation: { lat: 25.761681, lng: -80.191788 },
            completedLocation: { lat: 25.761681, lng: -80.191788 },
          },
        ],
        driverLocations: { d1: { lat: 25.761681, lng: -80.191788 } },
        importFeeFiles: [{ url: "https://storage.leak.example/fee-9f3a.pdf" }],
        cargoStatus: { "111222": { status: "arrived", updatedAt: 1717300002000, byName: "LEAK_BYNAME" } },
        kopeLines: {
          "111222": {
            endCustomer: "Temu",
            flight: "AA100",
            origin: "BOG",
            eta: "2026-06-02T12:00:00Z",
            arrivedAt: "2026-06-02T11:00:00Z",
          },
        },
        messages: [{ text: "LEAK_CHAT_hello" }],
        password: "LEAK_PASSWORD_xyz",
        pushToken: "LEAK_PUSH_TOKEN_abc",
        licenseNumber: "LEAK_LICENSE_D999",
      },
      {
        id: "rOpen",
        customerId: "c2",
        customerName: "Other Co",
        customerEmail: "LEAK_EMAIL_9f3a@example.com",
        tripDate: "2026-06-10",
        pickupTime: "11:00",
        from: "MIA",
        to: "Doral",
        status: "submitted",
        submittedAt: 1718000000000,
        createdAt: 1718000000000,
        updatedAt: 1718000000000,
        assignedDriverIds: [],
        assignedDriverNames: [],
        quotedAmount: null,
        quoteStatus: "no quote",
        awbLines: [
          {
            awbNumber: "999",
            qtyPieces: 1,
            type: "Loose",
            kilograms: 1,
            status: "submitted",
            assignedDriverId: null,
            assignedDriverName: null,
          },
        ],
      },
      {
        id: "rOld",
        customerId: "c1",
        customerName: "Acme Freight",
        tripDate: "2020-01-01",
        status: "submitted",
        quotedAmount: 50,
        awbLines: [{ awbNumber: "000", status: "submitted" }],
      },
    ],
    trips: [
      {
        id: "t1",
        driverId: "d1",
        driverName: "Sam Driver",
        driverEmail: "LEAK_DRIVER_EMAIL@example.com",
        date: "2026-06-02",
        timeStart: "09:00",
        timeFinish: "10:00",
        from: "MIA cargo",
        to: "Medley",
        qty: 1,
        unitTypes: ["AKE"],
        uldNumbers: ["A1"],
        awbNumber: "111-222",
        awbKeys: ["111222"],
        kilograms: 10,
        notes: "done",
        paid: false,
        invoiced: true,
        createdAt: 1717300003000,
        proofFiles: [{ url: "https://storage.leak.example/proof-9f3a.pdf", name: "p" }],
        signature: { url: "https://storage.leak.example/sig-9f3a.pdf" },
        signatureStrokes: [[0.424242, 0.131313]],
        password: "LEAK_PASSWORD_xyz",
      },
    ],
    conversations: [{ id: "d1", lastMessage: "LEAK_CHAT_COLLECTION" }],
    messages: [{ id: "m1", text: "LEAK_CHAT_COLLECTION" }],
  });
}

const JUNE = { from: "2026-06-01", to: "2026-06-30" };

describe("readApi source", () => {
  it("contains no Firestore writes", () => {
    const src = fs.readFileSync(path.join(__dirname, "../readApi.js"), "utf8");
    for (const token of [".set(", ".update(", ".delete(", ".add(", "batch(", "runTransaction"]) {
      assert.equal(src.includes(token), false, "readApi.js contains " + token);
    }
  });

  it("keeps existing function secret bindings and adds only readApi", () => {
    const src = fs.readFileSync(path.join(__dirname, "../index.js"), "utf8");
    const bindings = [
      "secrets: [GMAIL_USER, GMAIL_APP_PASSWORD], invoker: \"public\"",
      "secrets: [GMAIL_USER, GMAIL_APP_PASSWORD, GOOGLE_MAPS_ROUTES_API_KEY]",
      "{ document: \"tripRequests/{requestId}\", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] }",
      "secrets: [ANTHROPIC_API_KEY]",
      "secrets: [QB_CLIENT_ID], invoker: \"public\"",
      "secrets: [QB_CLIENT_ID, QB_CLIENT_SECRET]",
      "secrets: [GUIAS_SHARED_SECRET]",
      "secrets: [INTAKE_SHARED_SECRET], invoker: \"public\", cors: false",
      "secrets: [KOPE_FEED_API_KEY]",
      "secrets: [READ_API_KEY]",
    ];
    for (const binding of bindings) assert.equal(src.includes(binding), true, binding);
    assert.equal(src.split("exports.readApi").length - 1, 1);
  });
});

describe("trip stage", () => {
  function line(status) {
    return { status };
  }

  it("maps every AWB line status", () => {
    assert.equal(lineStage(line("submitted")), "requested");
    assert.equal(lineStage(line("assigned")), "assigned");
    assert.equal(lineStage(line("accepted")), "assigned");
    assert.equal(lineStage(line("in_progress")), "to_pickup");
    assert.equal(lineStage(line("picked_up")), "in_transit");
    assert.equal(lineStage(line("completed")), "delivered");
  });

  it("uses the least advanced open line and request rollup for invoiced and cancelled", () => {
    assert.equal(tripStage({ status: "cancelled", awbLines: [line("picked_up")] }), "cancelled");
    assert.equal(tripStage({ status: "invoiced", awbLines: [line("completed")] }), "invoiced");
    assert.equal(tripStage({ status: "completed", awbLines: [line("completed"), line("completed")] }), "delivered");
    assert.equal(tripStage({ status: "in_progress", awbLines: [line("completed"), line("picked_up")] }), "in_transit");
    assert.equal(tripStage({ status: "in_progress", awbLines: [line("in_progress"), line("picked_up")] }), "to_pickup");
    assert.equal(tripStage({ status: "in_progress", awbLines: [line("submitted"), line("picked_up")] }), "in_transit");
    assert.equal(tripStage({ status: "assigned", awbLines: [line("assigned"), line("accepted")] }), "assigned");
    assert.equal(tripStage({ status: "submitted", awbLines: [line("submitted")] }), "requested");
    assert.equal(tripStage({ status: "completed", awbLines: [] }), "delivered");
    assert.equal(tripStage({ status: "submitted", awbLines: [] }), "requested");
  });
});

describe("New York day bounds", () => {
  it("covers each civil day, including daylight-saving transitions", () => {
    for (const day of ["2026-01-15", "2026-03-08", "2026-07-15", "2026-11-01"]) {
      const bounds = nyDayBounds(day);
      assert.equal(formatNyDate(bounds.start), day);
      assert.equal(formatNyDate(bounds.endInclusive), day);
      assert.equal(formatNyDate(bounds.endInclusive + 1), addCalendarDays(day, 1));
    }
  });

  it("defaults to 92 inclusive days ending today", () => {
    const window = defaultDateWindow(NOW);
    assert.equal(window.to, "2026-06-15");
    assert.equal(window.from, addCalendarDays("2026-06-15", -(MAX_DAYS - 1)));
  });
});

describe("readApi http", () => {
  it("serves health and the contract without a key", async () => {
    const db = richDb();
    const handler = handlerFor(db);
    const health = await call(handler, { path: "/health" });
    assert.equal(health.statusCode, 200);
    assertNoStore(health);
    assert.deepEqual(health.body, {
      ok: true,
      service: "ack-trucking-read-api",
      read_only: true,
      configured: true,
    });
    assertPublic(health.body, "health");

    const prefixed = await call(handler, { path: "/readApi/health" });
    assert.equal(prefixed.statusCode, 200);
    assert.equal(prefixed.body.ok, true);
    const hosted = await call(handler, { path: "/api/v1/openapi.json" });
    assert.equal(hosted.statusCode, 200);
    assert.equal(hosted.body.openapi, "3.0.3");
    assert.equal(hosted.body.paths["/summary"] != null, true);
    assert.match(JSON.stringify(hosted.body), /quotedAmount/);
    assertPublic(hosted.body, "openapi");

    const missing = await call(handlerFor(db, ""), { path: "/health" });
    assert.equal(missing.body.configured, false);
    const threw = await call(
      createReadApi({
        db,
        getApiKey: () => {
          throw new Error("secret unavailable");
        },
        now: () => NOW,
      }),
      { path: "/health" }
    );
    assert.equal(threw.body.configured, false);
  });

  it("rejects missing and wrong keys, other methods, and an unconfigured key", async () => {
    const db = richDb();
    const handler = handlerFor(db);
    const missing = await call(handler, { path: "/summary", query: JUNE });
    assert.equal(missing.statusCode, 401);
    assert.deepEqual(missing.body, { error: "unauthorized" });
    assert.equal(missing.headersOut["www-authenticate"], "Bearer");
    assertNoStore(missing);

    const wrong = await call(handler, { path: "/trips", key: "nope", query: JUNE });
    assert.equal(wrong.statusCode, 401);
    const basic = await call(handler, { path: "/drivers", authorization: "Basic " + KEY });
    assert.equal(basic.statusCode, 401);

    const post = await call(handler, { method: "POST", path: "/health", key: KEY });
    assert.equal(post.statusCode, 405);
    assert.deepEqual(post.body, { error: "method_not_allowed" });
    assert.equal(post.headersOut.allow, "GET");
    assertNoStore(post);

    const unconfigured = await call(handlerFor(db, ""), { path: "/customers", key: KEY });
    assert.equal(unconfigured.statusCode, 503);
    assert.deepEqual(unconfigured.body, { error: "api_not_configured" });

    const unknown = await call(handler, { path: "/nope", key: KEY });
    assert.equal(unknown.statusCode, 404);
    assert.deepEqual(unknown.body, { error: "not_found" });
    assert.equal(db.writes.length, 0);
  });

  it("paginates, filters dates, and stops at 92 days", async () => {
    const db = createMockDb({
      tripRequests: [
        { id: "a", tripDate: "2026-06-01", status: "submitted", customerName: "A", awbLines: [{ status: "submitted", awbNumber: "1" }] },
        { id: "b", tripDate: "2026-06-15", status: "submitted", customerName: "B", awbLines: [{ status: "submitted", awbNumber: "2" }] },
        { id: "c", tripDate: "2026-06-20", status: "submitted", customerName: "C", awbLines: [{ status: "submitted", awbNumber: "3" }] },
        { id: "old", tripDate: "2026-01-01", status: "submitted", customerName: "Old", awbLines: [{ status: "submitted", awbNumber: "4" }] },
      ],
      trips: [],
      users: [],
    });
    const handler = handlerFor(db);
    const first = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: "2026-06-01", to: "2026-06-30", limit: "2" },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.total_matches, 3);
    assert.equal(first.body.returned, 2);
    assert.deepEqual(
      first.body.data.map((row) => row.id),
      ["c", "b"]
    );
    assert.ok(first.body.next_cursor);
    const second = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: "2026-06-01", to: "2026-06-30", limit: "2", cursor: first.body.next_cursor },
    });
    assert.deepEqual(
      second.body.data.map((row) => row.id),
      ["a"]
    );
    assert.equal(second.body.next_cursor, null);

    const narrow = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: "2026-06-01", to: "2026-06-10" },
    });
    assert.deepEqual(
      narrow.body.data.map((row) => row.id),
      ["a"]
    );

    const wide = await call(handler, {
      path: "/summary",
      key: KEY,
      query: { from: "2026-01-01", to: "2026-06-15" },
    });
    assert.equal(wide.statusCode, 400);
    assert.equal(wide.body.error, "bad_request");
    assert.match(wide.body.detail, /92/);

    const edgeFrom = addCalendarDays("2026-06-15", -(MAX_DAYS - 1));
    const edge = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: edgeFrom, to: "2026-06-15" },
    });
    assert.equal(edge.statusCode, 200);

    const badCursor = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: "2026-06-01", to: "2026-06-30", cursor: "%%%" },
    });
    assert.equal(badCursor.statusCode, 400);
    assert.equal(db.writes.length, 0);
  });

  it("applies New York day bounds to timestamp fields and defaults the window", async () => {
    const inside = nyDayBounds("2026-06-01").start;
    const db = createMockDb({
      tripRequests: [
        { id: "inside", tripDate: "2020-01-01", updatedAt: inside, status: "submitted", awbLines: [{ status: "submitted", awbNumber: "1" }] },
        { id: "before", tripDate: "2020-01-02", updatedAt: inside - 1, status: "submitted", awbLines: [{ status: "submitted", awbNumber: "2" }] },
        { id: "recent", tripDate: "2026-06-15", status: "submitted", awbLines: [{ status: "submitted", awbNumber: "3" }] },
        { id: "ancient", tripDate: "2020-01-01", status: "submitted", awbLines: [{ status: "submitted", awbNumber: "4" }] },
      ],
    });
    const handler = handlerFor(db);
    const ranged = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: "2026-06-01", to: "2026-06-01", date_field: "updatedAt" },
    });
    assert.deepEqual(
      ranged.body.data.map((row) => row.id),
      ["inside"]
    );

    const iso = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { from: "2026-06-15T00:00:00-04:00", to: "2026-06-15T23:00:00-04:00" },
    });
    assert.deepEqual(
      iso.body.data.map((row) => row.id),
      ["recent"]
    );

    const implicit = await call(handler, { path: "/trip-requests", key: KEY });
    assert.equal(implicit.body.from, defaultDateWindow(NOW).from);
    assert.equal(implicit.body.to, "2026-06-15");
    assert.deepEqual(
      implicit.body.data.map((row) => row.id),
      ["recent"]
    );
  });

  it("returns sale, cost, profit, and rates, and redacts everything else", async () => {
    const db = richDb();
    const handler = handlerFor(db);
    const paths = [
      { path: "/health" },
      { path: "/openapi.json" },
      { path: "/trip-requests", query: JUNE },
      { path: "/trip-requests/rPay" },
      { path: "/awbs", query: JUNE },
      { path: "/awbs/111-222" },
      { path: "/awbs/111222" },
      { path: "/trips", query: JUNE },
      { path: "/trips/t1" },
      { path: "/drivers" },
      { path: "/customers" },
      { path: "/summary", query: JUNE },
    ];
    for (const item of paths) {
      const res = await call(handler, { path: item.path, query: item.query, key: item.path === "/health" || item.path === "/openapi.json" ? undefined : KEY });
      assert.equal(res.statusCode, 200, item.path + " " + JSON.stringify(res.body));
      assertNoStore(res);
      assertPublic(res.body, item.path);
    }

    const list = await call(handler, { path: "/trip-requests", key: KEY, query: JUNE });
    const paid = list.body.data.find((row) => row.id === "rPay");
    assert.equal(paid.stage, "invoiced");
    assert.equal(paid.status, "invoiced");
    assert.equal(paid.source, "kope");
    assert.equal(paid.quotedAmount, 1234.56);
    assert.equal(paid.billRate, 77.25);
    assert.equal(paid.billType, "perTrip");
    assert.equal(paid.quickbooksInvoiceId, "QB_INV_555");
    assert.equal(paid.invoicedAt, "2026-06-02");
    assert.equal(paid.money.sale, 1234.56);
    assert.equal(paid.money.cost, 44);
    assert.equal(paid.money.profit, 1190.56);
    assert.equal(paid.money.cost_complete, true);
    assert.equal(paid.notes.length, 400);
    assert.deepEqual(paid.kopeGroup, { key: "g1", tripDate: "2026-06-02" });
    assert.deepEqual(paid.cargoStatus["111222"], { status: "arrived", updatedAt: 1717300002000 });
    const line = paid.awbLines[0];
    assert.equal(line.stage, "invoiced");
    assert.equal(line.status, "completed");
    assert.equal(line.has_awb_file, true);
    assert.equal(line.has_loa_file, false);
    assert.equal(line.origin, "BOG");
    assert.equal(line.endCustomer, "Temu");
    assert.equal(line.driverPayRate, 18.5);
    assert.equal(line.pay.amount, 40.25);
    assert.equal(line.pay.waitAmount, 2.5);
    assert.equal(line.pay.adjustmentAmount, 1.25);
    assert.equal(line.pay.overrideAmount, 40.25);
    assert.equal(line.pay.cost, 44);
    assert.equal(line.pay.adjustmentReason, "wait");

    const detail = await call(handler, { path: "/trip-requests/rPay", key: KEY });
    assert.equal(detail.body.data.tripLogs.length, 1);
    assert.equal(detail.body.data.tripLogs[0].cost, 18.5);
    assert.equal(detail.body.data.tripLogs[0].payRate, 18.5);
    assert.equal(detail.body.data.tripLogs[0].proof_count, 1);
    assert.equal(detail.body.data.tripLogs[0].has_signature, true);
    assert.equal(detail.body.data.tripLogs[0].paid, false);
    assert.equal(detail.body.data.tripLogs[0].invoiced, true);

    const awbs = await call(handler, { path: "/awbs", key: KEY, query: { ...JUNE, awb: "111-222" } });
    assert.equal(awbs.body.total_matches, 1);
    assert.equal(awbs.body.data[0].requestSale, 1234.56);
    assert.equal(awbs.body.data[0].requestProfit, 1190.56);
    assert.equal(awbs.body.data[0].pay.cost, 44);

    const dashed = await call(handler, { path: "/awbs/111-222", key: KEY });
    assert.equal(dashed.body.data.awbKey, "111222");
    assert.equal(dashed.body.data.lines.length, 1);
    assert.equal(dashed.body.data.trips.length, 1);

    const drivers = await call(handler, { path: "/drivers", key: KEY });
    assert.deepEqual(
      drivers.body.data.map((row) => row.uid),
      ["d2", "d1"]
    );
    const sam = drivers.body.data.find((row) => row.uid === "d1");
    assert.equal(sam.payRate, 18.5);
    assert.equal(sam.payType, "perTrip");
    assert.equal(sam.dailyMinPay, 100);
    assert.equal(sam.onDuty, true);
    assert.equal(sam.payAgreement.percentOfQuote, 40);
    assert.equal(sam.payAgreement.base, 10);
    const off = drivers.body.data.find((row) => row.uid === "d2");
    assert.equal(off.active, false);

    const customers = await call(handler, { path: "/customers", key: KEY, query: { customer: "acme" } });
    assert.equal(customers.body.total_matches, 1);
    assert.equal(customers.body.data[0].billRate, 77.25);
    assert.equal(customers.body.data[0].billType, "perTrip");

    const summary = await call(handler, { path: "/summary", key: KEY, query: JUNE });
    assert.equal(summary.body.data.trip_requests.total, 2);
    assert.equal(summary.body.data.trip_requests.by_stage.invoiced, 1);
    assert.equal(summary.body.data.trip_requests.by_stage.requested, 1);
    assert.equal(summary.body.data.trip_requests.by_customer["Acme Freight"], 1);
    assert.equal(summary.body.data.trip_requests.by_driver["Sam Driver"], 1);
    assert.equal(summary.body.data.trip_requests.by_end_customer.Temu, 1);
    assert.equal(summary.body.data.awb_lines.total, 2);
    assert.equal(summary.body.data.trips.total, 1);
    assert.equal(summary.body.data.money.sale, 1234.56);
    assert.equal(summary.body.data.money.cost, 44);
    assert.equal(summary.body.data.money.profit, 1190.56);
    assert.equal(summary.body.data.money.quoted_requests, 1);
    assert.equal(summary.body.data.money.unquoted_requests, 1);

    const invoiced = await call(handler, {
      path: "/trip-requests",
      key: KEY,
      query: { ...JUNE, stage: "invoiced", customer: "ACME", driver: "d1", source: "kope", end_customer: "temu", status: "invoiced" },
    });
    assert.deepEqual(
      invoiced.body.data.map((row) => row.id),
      ["rPay"]
    );

    const moving = createMockDb({
      tripRequests: [
        {
          id: "mix",
          tripDate: "2026-06-03",
          status: "in_progress",
          customerName: "Acme",
          awbLines: [
            { awbNumber: "1", status: "in_progress", assignedDriverName: "Sam" },
            { awbNumber: "2", status: "picked_up", assignedDriverName: "Sam" },
          ],
        },
      ],
    });
    const mixed = await call(handlerFor(moving), {
      path: "/trip-requests",
      key: KEY,
      query: JUNE,
    });
    assert.equal(mixed.body.data[0].stage, "to_pickup");
    assert.equal(db.writes.length, 0);
  });

  it("rejects filters that do not belong on an endpoint and hides internal failures", async () => {
    const db = richDb();
    const handler = handlerFor(db);
    const trips = await call(handler, { path: "/trips", key: KEY, query: { ...JUNE, stage: "delivered" } });
    assert.equal(trips.statusCode, 400);
    const drivers = await call(handler, { path: "/drivers", key: KEY, query: { from: "2026-06-01" } });
    assert.equal(drivers.statusCode, 400);
    const limit = await call(handler, { path: "/awbs", key: KEY, query: { ...JUNE, limit: "500" } });
    assert.equal(limit.statusCode, 400);

    const broken = createMockDb({});
    broken.collection = () => {
      throw new Error("database unavailable");
    };
    const failed = await call(handlerFor(broken), { path: "/summary", key: KEY, query: JUNE });
    assert.equal(failed.statusCode, 500);
    assert.deepEqual(failed.body, { error: "internal" });
    assertPublic(failed.body, "internal");
  });
});

describe("readApi MCP", { concurrency: false }, () => {
  const TOOL_NAMES = [
    "ack_summary",
    "ack_trip_requests_list",
    "ack_trip_requests_get",
    "ack_awbs_list",
    "ack_awbs_get",
    "ack_trips_list",
    "ack_trips_get",
    "ack_drivers_list",
    "ack_customers_list",
  ];

  function rpc(method, params, id) {
    const msg = { jsonrpc: "2.0", method: method };
    if (id !== null) msg.id = id === undefined ? 1 : id;
    if (params !== undefined) msg.params = params;
    return msg;
  }

  function toolData(res) {
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.content[0].type, "text");
    return JSON.parse(res.body.result.content[0].text);
  }

  it("speaks JSON-RPC, lists tools, and reads summary and AWBs without a key", async () => {
    const previous = process.env.MCP_REQUIRE_KEY;
    delete process.env.MCP_REQUIRE_KEY;
    try {
      const db = richDb();
      const handler = handlerFor(db);
      const init = await call(handler, {
        method: "POST",
        path: "/mcp",
        body: rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {} }),
      });
      assert.equal(init.statusCode, 200);
      assertNoStore(init);
      assert.equal(init.headersOut["access-control-allow-origin"], "*");
      assert.equal(init.body.result.protocolVersion, "2025-03-26");
      assert.equal(init.body.result.serverInfo.name, "ack-trucking-read-mcp");
      assert.equal(init.body.result.capabilities.tools.listChanged, false);

      const fallback = await call(handler, {
        method: "POST",
        path: "/readApi/mcp",
        body: rpc("initialize", { protocolVersion: "1999-01-01" }),
      });
      assert.equal(fallback.body.result.protocolVersion, "2025-11-25");

      const noted = await call(handler, {
        method: "POST",
        path: "/mcp",
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
      });
      assert.equal(noted.statusCode, 202);
      assert.equal(noted.body, undefined);

      const ping = await call(handler, { method: "POST", path: "/mcp", body: rpc("ping") });
      assert.deepEqual(ping.body.result, {});

      const listed = await call(handler, { method: "POST", path: "/mcp", body: rpc("tools/list") });
      assert.deepEqual(
        listed.body.result.tools.map((tool) => tool.name),
        TOOL_NAMES
      );
      assert.equal(listed.body.result.tools[0].annotations.readOnlyHint, true);
      assert.equal(listed.body.result.tools[0].run, undefined);

      const summary = await call(handler, {
        method: "POST",
        path: "/mcp",
        body: rpc("tools/call", { name: "ack_summary", arguments: JUNE }),
      });
      assertPublic(summary.body, "mcp summary");
      const summaryData = toolData(summary);
      assert.equal(summaryData.data.money.sale, 1234.56);
      assert.equal(summaryData.data.money.cost, 44);
      assert.equal(summaryData.data.money.profit, 1190.56);
      assert.equal(summaryData.data.trip_requests.by_stage.invoiced, 1);

      const awbs = await call(handler, {
        method: "POST",
        path: "/mcp",
        body: rpc("tools/call", { name: "ack_awbs_list", arguments: { ...JUNE, awb: "111-222" } }),
      });
      assertPublic(awbs.body, "mcp awbs");
      const awbData = toolData(awbs);
      assert.equal(awbData.total_matches, 1);
      assert.equal(awbData.data[0].requestProfit, 1190.56);
      assert.equal(awbData.data[0].pay.cost, 44);
      assert.equal(awbData.data[0].has_awb_file, true);
      assert.equal(awbData.data[0].billRate, 77.25);

      const one = await call(handler, {
        method: "POST",
        path: "/mcp",
        body: rpc("tools/call", { name: "ack_awbs_get", arguments: { ref: "111-222" } }),
      });
      assertPublic(one.body, "mcp awb");
      assert.equal(toolData(one).data.awbKey, "111222");

      const missing = await call(handler, {
        method: "POST",
        path: "/mcp",
        body: rpc("tools/nope"),
      });
      assert.equal(missing.statusCode, 200);
      assert.equal(missing.body.error.code, -32601);

      const bad = await call(handler, { method: "POST", path: "/mcp", body: "{not json" });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.body.error.code, -32700);

      const getMcp = await call(handler, { method: "GET", path: "/mcp" });
      assert.equal(getMcp.statusCode, 405);
      assert.equal(getMcp.headersOut.allow, "POST, OPTIONS");

      const options = await call(handler, { method: "OPTIONS", path: "/mcp" });
      assert.equal(options.statusCode, 204);
      assert.equal(options.headersOut["access-control-allow-origin"], "*");
      assert.match(options.headersOut["access-control-allow-headers"], /Authorization/);

      const rest = await call(handler, { path: "/summary", query: JUNE });
      assert.equal(rest.statusCode, 401);
      const posted = await call(handler, { method: "POST", path: "/health" });
      assert.equal(posted.statusCode, 405);
      assert.equal(posted.headersOut.allow, "GET");
      assert.equal(db.writes.length, 0);
    } finally {
      if (previous === undefined) delete process.env.MCP_REQUIRE_KEY;
      else process.env.MCP_REQUIRE_KEY = previous;
    }
  });

  it("requires the bearer key only when MCP_REQUIRE_KEY is on", async () => {
    const previous = process.env.MCP_REQUIRE_KEY;
    process.env.MCP_REQUIRE_KEY = "true";
    try {
      const db = richDb();
      const handler = handlerFor(db);
      const locked = await call(handler, { method: "POST", path: "/mcp", body: rpc("tools/list") });
      assert.equal(locked.statusCode, 401);
      assert.equal(locked.body.error.code, -32001);
      assert.equal(locked.headersOut["access-control-allow-origin"], "*");

      const wrong = await call(handler, { method: "POST", path: "/mcp", key: "nope", body: rpc("tools/list") });
      assert.equal(wrong.statusCode, 401);

      const opened = await call(handler, { method: "POST", path: "/mcp", key: KEY, body: rpc("tools/list") });
      assert.equal(opened.statusCode, 200);
      assert.equal(opened.body.result.tools.length, TOOL_NAMES.length);

      const rest = await call(handler, { path: "/customers" });
      assert.equal(rest.statusCode, 401);
      assert.deepEqual(rest.body, { error: "unauthorized" });
      const authed = await call(handler, { path: "/customers", key: KEY });
      assert.equal(authed.statusCode, 200);
      assert.equal(authed.body.data.find((row) => row.uid === "c1").billRate, 77.25);
      assert.equal(db.writes.length, 0);
    } finally {
      if (previous === undefined) delete process.env.MCP_REQUIRE_KEY;
      else process.env.MCP_REQUIRE_KEY = previous;
    }
  });
});
