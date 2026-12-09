import assert from "node:assert/strict";
import test from "node:test";
import { trackingText } from "@/lib/guias/magaya-docs";

test("the pickup order prints the reference AWB of the pickup in Tracking number / AWB", () => {
  // A draft with no number prints the reference alone.
  assert.equal(trackingText("", "729-12345675"), "729-12345675");
  // An AWB with its number keeps it, and the reference goes next to it.
  assert.equal(trackingText("045-52890364", "729-12345675"), "045-52890364 / REF 729-12345675");
  // No reference, or the same number, prints the AWB as before.
  assert.equal(trackingText("045-52890364", null), "045-52890364");
  assert.equal(trackingText("045-52890364", "045-52890364"), "045-52890364");
});
