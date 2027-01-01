import assert from "node:assert/strict";
import test from "node:test";
import { invoiceTotal, PACIFIKO_2588_LINES, profitFromInvoice } from "@/lib/guias/commission-profit";

const pacifikoCosts = {
  chw: 850,
  airline: 900,
  pickupNeeded: true,
  pickup: 40,
  transferNeeded: true,
  transfer: 35,
  bupNeeded: true,
  bup: 60,
};

test("AWB 045-52890762 invoice 2588 totals $1,638.00 and the commission uses that total", () => {
  assert.equal(invoiceTotal([...PACIFIKO_2588_LINES]), 1638);
  const result = profitFromInvoice(1638, pacifikoCosts);
  assert.equal(result.pending, false);
  assert.equal(result.invoiced, 1638);
  assert.equal(result.kope, 85);
  // 900 + 40 + 35 + 60 + 85 = 1120; profit 518
  assert.equal(result.costTotal, 1120);
  assert.equal(result.profit, 518);
  assert.equal(result.victor, 181.3);
  assert.equal(result.pamela, 51.8);
  assert.equal(result.ack, 284.9);
});

test("a missing cost leaves the commission pending and is never treated as zero", () => {
  const result = profitFromInvoice(1638, { ...pacifikoCosts, airline: null, bup: null });
  assert.equal(result.pending, true);
  assert.deepEqual(result.missing, ["aerolínea", "BUP"]);
  assert.equal(result.profit, null);
  assert.equal(result.victor, null);
  assert.equal(result.pamela, null);
  assert.equal(result.ack, null);
  assert.equal(result.costTotal, null);
  assert.equal(result.airline, null);
  assert.equal(result.kope, 85);
});

test("pickup and transfer that were not needed are zero, and a loose shipment needs no BUP", () => {
  const result = profitFromInvoice(200, {
    chw: 100,
    airline: 80,
    pickupNeeded: false,
    pickup: null,
    transferNeeded: false,
    transfer: null,
    bupNeeded: false,
    bup: null,
  });
  assert.equal(result.pending, false);
  assert.equal(result.pickup, 0);
  assert.equal(result.transfer, 0);
  assert.equal(result.bup, 0);
  assert.equal(result.kope, 10);
  assert.equal(result.profit, 110);
});
