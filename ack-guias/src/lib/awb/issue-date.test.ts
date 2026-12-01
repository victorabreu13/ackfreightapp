import assert from "node:assert/strict";
import test from "node:test";
import { issueDateIso, issueDateText, printMoment, todayIso } from "@/lib/awb/issue-date";

test("a day picked in the calendar is written the way the sheets print it", () => {
  assert.equal(issueDateText("2026-12-02"), "Dec/02/2026");
  assert.equal(issueDateText("2027-01-09"), "Jan/09/2027");
  assert.equal(issueDateText("2026-02-30"), null);
  assert.equal(issueDateText("12/02/2026"), null);
  assert.equal(issueDateText(""), null);
});

test("the printed date goes back to a calendar day", () => {
  assert.equal(issueDateIso("Dec/02/2026"), "2026-12-02");
  assert.equal(issueDateIso("dec/2/2026"), "2026-12-02");
  assert.equal(issueDateIso("Foo/02/2026"), null);
  assert.equal(issueDateIso(null), null);
});

test("today is the day in Miami, not in UTC", () => {
  // 02:00 UTC on Dec 2 is still the evening of Dec 1 in Miami.
  assert.equal(todayIso(new Date("2026-12-02T02:00:00Z")), "2026-12-01");
  assert.equal(todayIso(new Date("2026-12-02T15:00:00Z")), "2026-12-02");
});

test("documents print the day of the download, unless the AWB has a day still ahead", () => {
  const now = new Date("2026-12-01T15:00:00Z");
  assert.equal(printMoment("Dec/01/2026", now), now);
  assert.equal(printMoment("Nov/20/2026", now), now);
  assert.equal(printMoment(null, now), now);
  const ahead = printMoment("Dec/02/2026", now);
  assert.equal(ahead.toISOString(), "2026-12-02T12:00:00.000Z");
});
