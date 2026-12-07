const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  BILLING_CLIENT_NAME,
  awbsForEndCustomer,
  clientStage,
  fetchKopeFeed,
  mapFeedItem,
  parseFeedItem,
  planKopeSync,
  publicAwb,
  sinceParam,
} = require("../kopeFeed");

// The live feed row from the task, unchanged.
const SAMPLE = {
  id: "36911818682",
  awb: "369-11818682",
  client: "IVI Logistics",
  airline: { prefix: "369", name: "Atlas" },
  origin: "PVG",
  flight: "5Y8106",
  eta: "2026-12-04T15:40:00.000Z",
  arrived_at: "2026-12-05T03:10:00.000Z",
  pieces: 90,
  chargeable_kg: 1960,
  pickup_location: null,
  status: "at_kope",
  pickup_needed: false,
  cleared_7512: false,
  trucker: null,
  picked_up: true,
  at_kope_at: null,
  updated_at: "2026-12-06T15:22:00.000Z",
  version: "34b853d5",
};

const NOW = Date.parse("2026-12-07T15:00:00.000Z");
const CUSTOMER = { id: "cust-kope", name: "Kope Logistics", email: "ops@kope.example" };

function arriving(overrides = {}) {
  return {
    ...SAMPLE,
    status: "arriving",
    pickup_needed: true,
    arrived_at: null,
    picked_up: false,
    ...overrides,
  };
}

function run(items, extra = {}) {
  return planKopeSync({
    items,
    requests: extra.requests || [],
    markers: extra.markers || [],
    loggedAwbKeys: extra.loggedAwbKeys || [],
    customer: extra.customer === undefined ? CUSTOMER : extra.customer,
    now: NOW,
  });
}

function imported(raw, id = "r1") {
  const plan = run([raw]);
  assert.equal(plan.creates.length, 1, JSON.stringify(plan.reasons));
  const req = { id, ...plan.creates[0].request };
  const markers = plan.creates[0].markers.map((m) => ({ ...m, requestId: id }));
  return { req, markers };
}

describe("map the sample Kope AWB", () => {
  it("maps the sample object onto a KOPE LOGISTICS loose pickup", () => {
    const parsed = parseFeedItem(SAMPLE, NOW);
    assert.equal(parsed.ok, true);
    const mapped = mapFeedItem(parsed.item);
    assert.deepEqual(mapped, {
      id: "36911818682",
      awb: "369-11818682",
      awbKey: "36911818682",
      version: "34b853d5",
      billingClient: "KOPE LOGISTICS",
      endCustomer: "IVI Logistics",
      from: "Atlas",
      to: "KOPE LOGISTICS",
      pieces: 90,
      kilograms: 1960,
      type: "Loose",
      // arrived_at 2026-12-05 03:10Z is 22:10 the previous evening in New York.
      tripDate: "2026-12-04",
      pickupTime: "22:10",
      flight: "5Y8106",
      origin: "PVG",
      status: "at_kope",
      needsPickup: false,
      groupKey: "atlas|2026-12-04",
    });
    assert.equal(mapped.billingClient, BILLING_CLIENT_NAME);
  });

  it("uses the ETA when the freight has not arrived yet", () => {
    const mapped = mapFeedItem(parseFeedItem(arriving(), NOW).item);
    assert.equal(mapped.tripDate, "2026-12-04");
    assert.equal(mapped.pickupTime, "10:40");
    assert.equal(mapped.needsPickup, true);
  });

  it("does not create a trip for the sample, because it is already at Kope", () => {
    const plan = run([SAMPLE]);
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.updates.length, 0);
    assert.equal(plan.counts.created, 0);
    assert.equal(plan.reasons.past_pickup, 1);
  });
});

describe("dedupe", () => {
  it("does not create an AWB that was typed onto a trip by hand", () => {
    const hand = {
      id: "hand",
      status: "submitted",
      awbLines: [
        { awbNumber: "36911818682", qtyPieces: 4, kilograms: 10, status: "submitted", assignedDriverId: null },
      ],
    };
    const plan = run([arriving()], { requests: [hand] });
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.reasons.already_on_request, 1);
  });

  it("treats dashes and case as the same AWB", () => {
    const hand = {
      id: "hand",
      status: "submitted",
      awbLines: [
        { awbNumber: "369-11818682", qtyPieces: 4, kilograms: 10, status: "submitted", assignedDriverId: null },
      ],
    };
    const plan = run([arriving({ awb: "369 11818682" })], { requests: [hand] });
    assert.equal(plan.reasons.already_on_request, 1);
  });

  it("does not create an AWB already on a driver trip log", () => {
    const plan = run([arriving()], { loggedAwbKeys: ["369-11818682"] });
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.reasons.already_logged, 1);
  });

  it("does not recreate an AWB dispatch removed after the feed imported it", () => {
    const { markers } = imported(arriving());
    const plan = run([arriving({ version: "next" })], { markers });
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.reasons.already_imported, 1);
  });

  it("ignores a second copy of the same AWB in one feed page", () => {
    const plan = run([arriving(), arriving({ version: "other" })]);
    assert.equal(plan.counts.created, 1);
    assert.equal(plan.reasons.duplicate_in_feed, 1);
  });

  it("does not guess when the same AWB is already on two trips", () => {
    const line = { awbNumber: "369-11818682", qtyPieces: 1, kilograms: 1, status: "submitted", assignedDriverId: null };
    const plan = run([arriving()], {
      requests: [
        { id: "a", status: "submitted", awbLines: [{ ...line }] },
        { id: "b", status: "submitted", awbLines: [{ ...line }] },
      ],
    });
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.updates.length, 0);
    assert.equal(plan.reasons.ambiguous, 1);
  });

  it("a cancelled request does not keep the AWB", () => {
    const plan = run([arriving()], {
      requests: [
        {
          id: "old",
          status: "cancelled",
          awbLines: [
            { awbNumber: "369-11818682", qtyPieces: 1, kilograms: 1, status: "submitted", assignedDriverId: null },
          ],
        },
      ],
    });
    assert.equal(plan.counts.created, 1);
  });
});

describe("grouping and the request we write", () => {
  it("puts the same airline and arrival day on one Requested trip, billed to KOPE", () => {
    const second = arriving({
      id: "18011111111",
      awb: "180-11111111",
      client: "Temu",
      pieces: 12,
      chargeable_kg: 400,
      version: "aaa",
    });
    const plan = run([arriving(), second]);
    assert.equal(plan.creates.length, 1);
    assert.equal(plan.counts.created, 2);
    const req = plan.creates[0].request;
    assert.equal(req.status, "submitted");
    assert.equal(req.customerId, CUSTOMER.id);
    assert.equal(req.customerName, "Kope Logistics");
    assert.equal(req.from, "Atlas");
    assert.equal(req.to, "KOPE LOGISTICS");
    assert.equal(req.quoteStatus, "no quote");
    assert.equal(req.quotedAmount, null);
    assert.equal(req.awbLines.length, 2);
    assert.equal(req.awbLines[0].type, "Loose");
    assert.equal(req.awbLines[0].status, "submitted");
    assert.equal(req.awbLines[0].assignedDriverId, null);
    assert.deepEqual(req.assignedDriverIds, []);
    assert.match(req.notes, /IVI Logistics/);
    assert.match(req.notes, /Temu/);
    assert.equal(req.kopeLines["36911818682"].endCustomer, "IVI Logistics");
    assert.equal(req.kopeLines["18011111111"].pieces, 12);
    assert.ok(!("billRate" in req));
  });

  it("splits a different airline, a different day, and an 11th AWB onto their own trips", () => {
    const same = Array.from({ length: 11 }, (_, i) =>
      arriving({
        id: `3690000000${i}`,
        awb: `369-0000000${i}`,
        version: `v${i}`,
      })
    );
    const otherAirline = arriving({
      id: "99900000001",
      awb: "999-00000001",
      airline: { prefix: "999", name: "Air China Cargo" },
      version: "china",
    });
    const otherDay = arriving({
      id: "36900000099",
      awb: "369-00000099",
      eta: "2026-12-06T15:00:00.000Z",
      version: "nextday",
    });
    const plan = run([...same, otherAirline, otherDay]);
    assert.equal(plan.counts.created, 13);
    assert.equal(plan.creates.length, 4);
    const sizes = plan.creates.map((c) => c.request.awbLines.length).sort((a, b) => a - b);
    assert.deepEqual(sizes, [1, 1, 1, 10]);
    const froms = new Set(plan.creates.map((c) => c.request.from));
    assert.ok(froms.has("Atlas"));
    assert.ok(froms.has("Air China Cargo"));
  });

  it("uses pickup_location as the pickup when the feed has one", () => {
    const mapped = mapFeedItem(
      parseFeedItem(arriving({ pickup_location: "Building 7" }), NOW).item
    );
    assert.equal(mapped.from, "Building 7");
    assert.equal(mapped.groupKey, "building7|2026-12-04");
  });

  it("appends a new AWB onto the open Kope trip for that airline and day", () => {
    const { req, markers } = imported(arriving());
    const extra = arriving({ id: "18011111111", awb: "180-11111111", client: "Temu", version: "t" });
    const plan = run([extra], { requests: [req], markers });
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.counts.created, 1);
    assert.equal(plan.updates.length, 1);
    assert.equal(plan.updates[0].requestId, "r1");
    assert.equal(plan.updates[0].patch.awbLines.length, 2);
    assert.match(plan.updates[0].patch.notes, /Temu/);
  });
});

describe("updates never touch assigned or edited trips", () => {
  it("updates pieces, weight, and ETA while the request is still untouched", () => {
    const { req, markers } = imported(arriving());
    const changed = arriving({
      version: "new-version",
      pieces: 80,
      chargeable_kg: 1500,
      eta: "2026-12-04T18:00:00.000Z",
    });
    const plan = run([changed], { requests: [req], markers });
    assert.equal(plan.counts.updated, 1);
    assert.equal(plan.creates.length, 0);
    const line = plan.updates[0].patch.awbLines[0];
    assert.equal(line.qtyPieces, 80);
    assert.equal(line.kilograms, 1500);
    assert.equal(line.status, "submitted");
    assert.equal(plan.updates[0].patch.tripDate, "2026-12-04");
    assert.equal(plan.updates[0].patch.pickupTime, "13:00");
    assert.equal(plan.updates[0].patch.quotedAmount, undefined);
    assert.equal(plan.updates[0].markers[0].version, "new-version");
  });

  it("leaves a request alone when the feed version did not change", () => {
    const { req, markers } = imported(arriving());
    const plan = run([arriving()], { requests: [req], markers });
    assert.equal(plan.updates.length, 0);
    assert.equal(plan.reasons.unchanged, 1);
  });

  it("does not overwrite pieces after a dispatcher assigns the AWB", () => {
    const { req, markers } = imported(arriving());
    req.awbLines[0].status = "assigned";
    req.awbLines[0].assignedDriverId = "driver-1";
    req.awbLines[0].assignedDriverName = "Jhovanny Barazarte";
    req.status = "assigned";
    req.assignedDriverIds = ["driver-1"];
    const plan = run([arriving({ version: "next", pieces: 10 })], { requests: [req], markers });
    assert.equal(plan.updates.length, 0);
    assert.equal(plan.reasons.assigned_or_edited, 1);
  });

  it("does not overwrite pieces or the pickup time a person already changed", () => {
    const { req, markers } = imported(arriving());
    req.awbLines[0].qtyPieces = 77;
    const editedPieces = run([arriving({ version: "next", pieces: 10 })], { requests: [req], markers });
    assert.equal(editedPieces.reasons.assigned_or_edited, 1);
    assert.equal(editedPieces.updates.length, 0);

    const { req: req2, markers: markers2 } = imported(arriving(), "r2");
    req2.pickupTime = "09:00";
    const editedTime = run([arriving({ version: "next", eta: "2026-12-04T20:00:00.000Z" })], {
      requests: [req2],
      markers: markers2,
    });
    assert.equal(editedTime.reasons.assigned_or_edited, 1);
  });

  it("does not append onto a trip whose note dispatch edited", () => {
    const { req, markers } = imported(arriving());
    req.notes = "Call the warehouse first";
    const extra = arriving({ id: "18011111111", awb: "180-11111111", version: "t" });
    const plan = run([extra], { requests: [req], markers });
    assert.equal(plan.creates.length, 1);
    assert.equal(plan.updates.length, 0);
    assert.equal(plan.creates[0].request.awbLines.length, 1);
  });

  it("skips the feed when no KOPE LOGISTICS customer account exists", () => {
    const plan = run([arriving()], { customer: null });
    assert.equal(plan.creates.length, 0);
    assert.equal(plan.reasons.no_customer, 1);
  });

  it("still updates an existing trip when the customer lookup fails", () => {
    const { req, markers } = imported(arriving());
    const plan = run([arriving({ version: "next", pieces: 70 })], {
      requests: [req],
      markers,
      customer: null,
    });
    assert.equal(plan.counts.updated, 1);
    assert.equal(plan.updates[0].patch.awbLines[0].qtyPieces, 70);
  });
});

describe("what a client is allowed to see", () => {
  it("shows the trip's own status and hides invoiced as delivered", () => {
    assert.equal(clientStage("submitted", "submitted"), "requested");
    assert.equal(clientStage("assigned", "accepted"), "assigned");
    assert.equal(clientStage("in_progress", "in_progress"), "to_pickup");
    assert.equal(clientStage("in_progress", "picked_up"), "in_transit");
    assert.equal(clientStage("completed", "completed"), "delivered");
    assert.equal(clientStage("invoiced", "completed"), "delivered");
    assert.equal(clientStage("cancelled", "picked_up"), "cancelled");
  });

  it("gives IVI only IVI's AWBs and no prices", () => {
    const { req } = imported(arriving());
    const temu = arriving({ id: "18011111111", awb: "180-11111111", client: "Temu", version: "t" });
    const both = run([temu], { requests: [req], markers: imported(arriving()).markers });
    const stored = {
      ...req,
      awbLines: both.updates[0].patch.awbLines,
      kopeLines: both.updates[0].patch.kopeLines,
      quotedAmount: 500,
      quoteStatus: "quoted",
    };
    const ivi = awbsForEndCustomer([stored], "IVI Logistics");
    const temuRows = awbsForEndCustomer([stored], "ivi-logistics");
    assert.equal(ivi.length, 1);
    assert.equal(ivi[0].awbNumber, "369-11818682");
    assert.equal(ivi[0].stage, "requested");
    assert.equal(ivi[0].pieces, 90);
    assert.equal(temuRows.length, 1);
    assert.deepEqual(awbsForEndCustomer([stored], "Temu").map((r) => r.awbNumber), ["180-11111111"]);
    assert.deepEqual(awbsForEndCustomer([stored], "KOPE LOGISTICS"), []);
    assert.deepEqual(awbsForEndCustomer([stored], "IV"), []);
    const row = publicAwb(stored, stored.awbLines[0], stored.kopeLines["36911818682"]);
    for (const secret of ["quotedAmount", "quoteStatus", "billRate", "customerEmail", "notes"]) {
      assert.equal(secret in row, false);
    }
  });
});

describe("feed HTTP", () => {
  it("sends the bearer key and the inbound statuses, and does not echo the key on failure", async () => {
    let seen = null;
    const ok = await fetchKopeFeed({
      apiKey: "super-secret",
      since: "2026-12-07T00:00:00.000Z",
      fetchImpl: async (url, init) => {
        seen = { url, init };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ generated_at: "2026-12-07T01:00:00.000Z", count: 1, data: [SAMPLE] }),
        };
      },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.data.length, 1);
    assert.match(seen.url, /status=arriving%2Carrived%2Cpicked_up%2Cat_kope/);
    assert.match(seen.url, /since=2026-12-07/);
    assert.equal(seen.init.headers.Authorization, "Bearer super-secret");

    const denied = await fetchKopeFeed({
      apiKey: "super-secret",
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => "nope super-secret" }),
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 401);
    assert.equal(denied.error.includes("super-secret"), false);
  });

  it("backs the since cursor up 15 minutes", () => {
    assert.equal(sinceParam("2026-12-07T01:00:00.000Z"), "2026-12-07T00:45:00.000Z");
    assert.equal(sinceParam(""), "");
  });
});
