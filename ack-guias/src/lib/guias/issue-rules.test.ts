import assert from "node:assert/strict";
import test from "node:test";
import { hasRate, issueReadyError } from "@/lib/guias/issue-rules";

test("an AWB needs a rate above zero on one of its lines to be issued", () => {
  assert.equal(hasRate([{ rate: 1.7 }]), true);
  assert.equal(hasRate([{ rate: 0 }]), false);
  assert.equal(hasRate([{ rate: null }]), false);
  assert.equal(hasRate([{}]), false);
  assert.equal(hasRate([]), false);
  assert.equal(hasRate([{ rate: Number.NaN }]), false);
});

test("a new issue needs a confirmed client and the person who booked it", () => {
  assert.equal(issueReadyError({ client: "PACIFIKO", bookedBy: "Ana", dg: false, unNumbers: "", dgSpotRate: null, lines: [{ rate: 1.5 }] }), null);
  assert.match(issueReadyError({ client: "Por confirmar", bookedBy: "Ana", dg: false, unNumbers: "", dgSpotRate: null, lines: [{ rate: 1.5 }] }) ?? "", /Por confirmar/);
});
