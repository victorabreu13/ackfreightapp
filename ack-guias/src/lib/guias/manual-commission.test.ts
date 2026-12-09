import assert from "node:assert/strict";
import test from "node:test";
import { planManualCommission, type ManualCommissionInput } from "@/lib/guias/manual-commission";

const people = ["Victor", "Pamela", "Andres"];
const clients = ["PACIFIKO", "CCS RSO"];
const input = (over: Partial<ManualCommissionInput> = {}): ManualCommissionInput => ({
  date: "2026-11-27", awb: "045-12345675", client: "pacifiko", profit: "$1,200.50", invoiceNo: "", note: "", clientPaid: false,
  splits: [{ payee: "Victor", pct: "35" }, { payee: "", pct: "" }], ...over,
});

test("a commission by hand is a shipment with its profit and the share of each person", () => {
  const plan = planManualCommission(input(), people, clients);
  assert.ok(!("error" in plan));
  if ("error" in plan) return;
  assert.equal(plan.shipment.profit, 1200.5);
  assert.equal(plan.shipment.client, "PACIFIKO");
  assert.deepEqual(plan.splits, [{ payee: "Victor", pct: 35 }]);
});

test("a client that is not in Clients & team is kept as typed, in capitals", () => {
  const plan = planManualCommission(input({ client: "  new  client llc " }), people, clients);
  assert.ok(!("error" in plan));
  if ("error" in plan) return;
  assert.equal(plan.shipment.client, "NEW CLIENT LLC");
});

test("two people can share it, and the percentages cannot pass 100", () => {
  const two = planManualCommission(input({ splits: [{ payee: "Victor", pct: "35" }, { payee: "Pamela", pct: "10%" }] }), people, clients);
  assert.ok(!("error" in two));
  if (!("error" in two)) assert.deepEqual(two.splits, [{ payee: "Victor", pct: 35 }, { payee: "Pamela", pct: 10 }]);
  assert.ok("error" in planManualCommission(input({ splits: [{ payee: "Victor", pct: "60" }, { payee: "Pamela", pct: "50" }] }), people, clients));
});

test("what is missing or wrong is refused with a reason", () => {
  const refused = (over: Partial<ManualCommissionInput>) => {
    const plan = planManualCommission(input(over), people, clients);
    assert.ok("error" in plan);
    return "error" in plan ? plan.error : "";
  };
  assert.match(refused({ date: "27/11/2026" }), /date/);
  assert.match(refused({ awb: "  " }), /AWB/);
  assert.match(refused({ client: "" }), /client/);
  assert.match(refused({ profit: "abc" }), /profit/);
  assert.match(refused({ profit: "0" }), /0/);
  assert.match(refused({ splits: [{ payee: "", pct: "" }] }), /who earns/);
  assert.match(refused({ splits: [{ payee: "Nobody", pct: "10" }] }), /not on the team/);
  assert.match(refused({ splits: [{ payee: "Victor", pct: "" }] }), /percentage/);
  assert.match(refused({ splits: [{ payee: "Victor", pct: "10" }, { payee: "Victor", pct: "10" }] }), /twice/);
});
