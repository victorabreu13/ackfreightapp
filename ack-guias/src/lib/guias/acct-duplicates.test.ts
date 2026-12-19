import assert from "node:assert/strict";
import test from "node:test";
import { awbDigits, pairDuplicates } from "@/lib/guias/acct-duplicates";

test("an AWB is the same with dashes or without", () => {
  assert.equal(awbDigits("045-56631875"), "04556631875");
  assert.equal(awbDigits(" 045 5663 1875 "), "04556631875");
  assert.equal(awbDigits(null), "");
});

test("a row made from an AWB of the system is paired with the row of the Sheet with the same AWB", () => {
  const fresh = [
    { id: "f1", awb: "045-56631875", blocked: null },
    { id: "f2", awb: "729-95967351", blocked: null },
    { id: "f3", awb: "810-51954943", blocked: null },
  ];
  const old = [
    { id: "o1", awb: "045-56631875" },
    { id: "o2", awb: "72995967351" },
  ];
  assert.deepEqual(pairDuplicates(fresh, old), [
    { freshId: "f1", oldId: "o1", awb: "045-56631875", blocked: null },
    { freshId: "f2", oldId: "o2", awb: "729-95967351", blocked: null },
  ]);
});

test("a pair is blocked when the new row has an invoice or a paid commission, or the Sheet has the AWB twice", () => {
  const fresh = [
    { id: "f1", awb: "045-56631875", blocked: "Has invoice #2210." },
    { id: "f2", awb: "729-95967351", blocked: null },
  ];
  const old = [
    { id: "o1", awb: "045-56631875" },
    { id: "o2", awb: "729-95967351" },
    { id: "o3", awb: "729-95967351" },
  ];
  const pairs = pairDuplicates(fresh, old);
  assert.equal(pairs[0].blocked, "Has invoice #2210.");
  assert.equal(pairs[0].oldId, "o1");
  assert.equal(pairs[1].oldId, null);
  assert.match(pairs[1].blocked ?? "", /Several rows/);
});

test("a short or empty AWB never matches", () => {
  assert.deepEqual(pairDuplicates([{ id: "f", awb: "", blocked: null }], [{ id: "o", awb: "" }]), []);
});
