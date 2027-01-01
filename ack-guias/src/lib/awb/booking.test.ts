import assert from "node:assert/strict";
import test from "node:test";
import { bookingEmail, bookingLineStatus, parseEmails, planBooking, planBulkStatus, planStockStatus, stockRoute, type BookingInput } from "@/lib/awb/booking";

const airline = { name: "LATAM", available: 3, emails: ["cargo@latam.com"] };
const input = (over: Partial<BookingInput> = {}): BookingInput => ({
  prefix: "045",
  notes: "  Perishables  ",
  lines: [{ origin: "mia", destination: "bog", pieces: "4", kgs: "1,250.5", rate: "$2.10", date: "2026-12-05" }],
  ...over,
});

test("a booking request is its lines, checked and tidied", () => {
  const plan = planBooking(input(), airline);
  assert.ok(!("error" in plan));
  if ("error" in plan) return;
  assert.equal(plan.notes, "Perishables");
  assert.deepEqual(plan.lines, [{ origin: "MIA", destination: "BOG", pieces: 4, kgs: 1250.5, rate: 2.1, shipDate: "2026-12-05" }]);
});

test("pieces, rate and date are optional, and blank lines are ignored", () => {
  const plan = planBooking(
    input({ lines: [{ origin: "MIA", destination: "UIO", pieces: "", kgs: "300", rate: "", date: "" }, { origin: "", destination: "", pieces: "", kgs: "", rate: "", date: "" }] }),
    airline,
  );
  assert.ok(!("error" in plan));
  if ("error" in plan) return;
  assert.equal(plan.lines.length, 1);
  assert.deepEqual([plan.lines[0].pieces, plan.lines[0].rate, plan.lines[0].shipDate], [null, null, null]);
});

test("what is missing is refused with the reason", () => {
  const refused = (over: Partial<BookingInput>, who = airline) => {
    const plan = planBooking(input(over), who);
    assert.ok("error" in plan);
    return "error" in plan ? plan.error : "";
  };
  const line = (over: Partial<BookingInput["lines"][number]>) => ({ ...input().lines[0], ...over });
  assert.match(refused({ prefix: "" }), /airline/);
  assert.match(refused({ lines: [] }), /at least one line/);
  assert.match(refused({ lines: [line({ origin: "MI" })] }), /Line 1: the origin/);
  assert.match(refused({ lines: [line({ destination: "12" })] }), /destination/);
  assert.match(refused({ lines: [line({ destination: "MIA" })] }), /same/);
  assert.match(refused({ lines: [line({ kgs: "" })] }), /kgs/);
  assert.match(refused({ lines: [line({ kgs: "0" })] }), /kgs/);
  assert.match(refused({ lines: [line({ pieces: "1.5" })] }), /pieces/);
  assert.match(refused({ lines: [line({ rate: "abc" })] }), /rate/);
  assert.match(refused({ lines: [line({ date: "12/05/2026" })] }), /date/);
  assert.match(refused({}, { ...airline, emails: [] }), /no email for bookings/);
});

test("a request cannot have more lines than free numbers", () => {
  const two = { ...input().lines[0] };
  const plan = planBooking(input({ lines: [two, two, two, two] }), airline);
  assert.ok("error" in plan && /Only 3 free AWB numbers/.test(plan.error));
  const none = planBooking(input(), { ...airline, available: 0 });
  assert.ok("error" in none && /no free AWB numbers/.test(none.error));
});

test("the email names every AWB with its route, kgs and rate", () => {
  const plan = planBooking(input({ lines: [input().lines[0], { origin: "MIA", destination: "UIO", pieces: "", kgs: "300", rate: "", date: "" }] }), airline);
  assert.ok(!("error" in plan));
  if ("error" in plan) return;
  const email = bookingEmail({
    airline: "LATAM",
    lines: plan.lines.map((line, index) => ({ ...line, awb: index === 0 ? "045-22416284" : "045-22416295" })),
    notes: plan.notes,
    requester: { name: "Pamela", email: "pamela@ackfreight.com" },
  });
  assert.equal(email.subject, "Booking request - LATAM - 2 AWBs - MIA-BOG, MIA-UIO - 1,550.5 kg");
  assert.match(email.text, /1\. AWB 045-22416284 \| MIA - BOG \| 4 pcs \| 1,250.5 kg \| Rate asked: USD 2.10\/kg \| Date: 12\/05\/2026/);
  assert.match(email.text, /2\. AWB 045-22416295 \| MIA - UIO \| - pcs \| 300 kg \| Rate asked: - /);
  assert.match(email.text, /Perishables/);
  assert.match(email.html, /<b>045-22416284<\/b>/);
  const one = bookingEmail({ airline: "LATAM", lines: [{ ...plan.lines[0], awb: "045-22416284" }], notes: null, requester: { name: "<b>X</b>", email: "x@ackfreight.com" } });
  assert.equal(one.subject, "Booking request - LATAM - 045-22416284 - MIA-BOG - 1,250.5 kg");
  assert.ok(!one.html.includes("<b>X</b>"));
});

test("emails typed in a box are split, lowercased and checked", () => {
  assert.deepEqual(parseEmails("Cargo@Latam.com; ops@latam.com,\nnot-an-email  cargo@latam.com"), { emails: ["cargo@latam.com", "ops@latam.com"], refused: ["not-an-email"] });
  assert.deepEqual(parseEmails("  "), { emails: [], refused: [] });
});

test("a booking line is booked, used, void or released, as its number says", () => {
  assert.equal(bookingLineStatus("booked"), "booked");
  assert.equal(bookingLineStatus("reserved"), "used");
  assert.equal(bookingLineStatus("used"), "used");
  assert.equal(bookingLineStatus("void"), "void");
  assert.equal(bookingLineStatus("available"), "released");
  assert.equal(bookingLineStatus(null), "released");
});

test("the status of a number is changed by hand unless an AWB holds it", () => {
  assert.deepEqual(planStockStatus({ status: "available", documentId: null }, "booked"), { status: "booked", unlinkBooking: false });
  assert.deepEqual(planStockStatus({ status: "booked", documentId: null }, "available"), { status: "available", unlinkBooking: true });
  assert.deepEqual(planStockStatus({ status: "reserved", documentId: null }, "void"), { status: "void", unlinkBooking: false });
  assert.ok("error" in planStockStatus({ status: "used", documentId: "doc1" }, "available"));
  assert.ok("error" in planStockStatus({ status: "available", documentId: null }, "available"));
  assert.ok("error" in planStockStatus({ status: "available", documentId: null }, "reserved"));
});

test("several numbers change status together, leaving out the ones an AWB holds and the ones that already have it", () => {
  const rows = [
    { id: "a", status: "available", documentId: null },
    { id: "b", status: "booked", documentId: null },
    { id: "c", status: "used", documentId: "doc1" },
    { id: "d", status: "void", documentId: null },
  ];
  assert.deepEqual(planBulkStatus(rows, "void"), { status: "void", ids: ["a", "b"], unlinkBooking: false, skippedAttached: 1, skippedSame: 1 });
  assert.deepEqual(planBulkStatus(rows, "available"), { status: "available", ids: ["b", "d"], unlinkBooking: true, skippedAttached: 1, skippedSame: 1 });
  assert.ok("error" in planBulkStatus([], "void"));
  assert.ok("error" in planBulkStatus(rows, "reserved"));
  assert.ok("error" in planBulkStatus([rows[2]], "void"));
  assert.ok("error" in planBulkStatus([rows[3]], "void"));
});

test("a number that is booked or used shows its route, and a free one shows none", () => {
  const line = { origin: "MIA", destination: "BOG" };
  assert.equal(stockRoute({ status: "booked", bookingLine: line }), "MIA-BOG");
  assert.equal(stockRoute({ status: "available" }), "");
  assert.equal(stockRoute({ status: "available", bookingLine: line }), "");
  assert.equal(stockRoute({ status: "void", bookingLine: line }), "");
  // The AWB that holds the number wins over the booking, and an empty origin is Miami.
  assert.equal(stockRoute({ status: "used", document: { departure: null, destination: "GUA" }, bookingLine: line }), "MIA-GUA");
  assert.equal(stockRoute({ status: "used", document: { departure: "mia", destination: "Guatemala City" } }), "MIA-GUA");
  assert.equal(stockRoute({ status: "used", document: { departure: "MIA", destination: null } }), "");
  assert.equal(stockRoute({ status: "reserved" }), "");
});
