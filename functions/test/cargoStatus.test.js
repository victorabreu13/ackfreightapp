const test = require("node:test");
const assert = require("node:assert/strict");
const { planCargoStatus } = require("../cargoStatus");

const request = { customerId: "c1", status: "assigned", awbLines: [{ awbNumber: "369-11019116" }] };

test("dispatch and the owning customer set the status; others can't", () => {
  assert.deepEqual(planCargoStatus(request, "admin", "a", "36911019116", "departed"), {
    ok: true,
    key: "36911019116",
    status: "departed",
  });
  assert.equal(planCargoStatus(request, "customer", "c1", "369-11019116", "arrived").ok, true);
  assert.equal(planCargoStatus(request, "customer", "c2", "369-11019116", "arrived").ok, false);
  assert.equal(planCargoStatus(request, "driver", "d", "369-11019116", "arrived").ok, false);
});

test("an empty status clears it; unknown statuses, AWBs and cancelled trips are refused", () => {
  assert.equal(planCargoStatus(request, "admin", "a", "369-11019116", "").status, null);
  assert.equal(planCargoStatus(request, "admin", "a", "369-11019116", "lost").ok, false);
  assert.equal(planCargoStatus(request, "admin", "a", "111-1", "arrived").ok, false);
  assert.equal(planCargoStatus({ ...request, status: "cancelled" }, "admin", "a", "369-11019116", "arrived").ok, false);
  assert.equal(planCargoStatus(null, "admin", "a", "369-11019116", "arrived").ok, false);
});
