import assert from "node:assert/strict";
import test from "node:test";
import { mergeAirlineNames } from "@/lib/awb/airline-names";

test("an airline the prefixes table does not know takes the name of its carrier", () => {
  const names = mergeAirlineNames(
    [{ prefix: "045", airline: "LATAM" }, { prefix: "729", airline: "Avianca" }],
    [{ prefix: "592", name: "SUNRISE AIR CARGO" }, { prefix: "045", name: "LATAM AIRLINES CARGO (MIA)" }, { prefix: null, name: "NO PREFIX" }],
  );
  assert.equal(names.get("592"), "SUNRISE AIR CARGO");
  // The short name of the prefixes table wins over the carrier.
  assert.equal(names.get("045"), "LATAM");
  assert.equal(names.get("729"), "Avianca");
  assert.equal(names.size, 3);
});

test("a name typed with the booking emails is the last resort", () => {
  const names = mergeAirlineNames([], [], [{ prefix: "369", airline: "ATLAS AIR" }]);
  assert.equal(names.get("369"), "ATLAS AIR");
  assert.equal(mergeAirlineNames([], [{ prefix: "369", name: "ATLAS AIR CARGO" }], [{ prefix: "369", airline: "ATLAS" }]).get("369"), "ATLAS AIR CARGO");
});
