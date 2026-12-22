import assert from "node:assert/strict";
import test from "node:test";
import { isoDay } from "@/lib/guias/acct-format";
import {
  commissionCsv,
  commissionDateWhere,
  commissionMatches,
  commissionMonths,
  commissionStatement,
  commissionTotal,
  filterCommissionRows,
  parsePaidOn,
  resolveInvoiceNo,
  type CommissionListRow,
} from "@/lib/guias/commission-list";
import { commissionWorkbook } from "@/lib/guias/commission-export";

const row = (over: Partial<CommissionListRow> = {}): CommissionListRow => ({
  splitId: "s1",
  date: "2026-11-04",
  awb: "045-56631411",
  client: "PACIFIKO",
  airline: "Avianca",
  invoiceNo: "3000",
  clientPaid: true,
  profit: 500.78,
  pct: 25,
  commission: 125.2,
  paid: false,
  paidOn: "",
  ...over,
});

test("search matches AWB, invoice number, client or airline, ignoring case", () => {
  const sample = row();
  assert.equal(commissionMatches(sample, "5663"), true);
  assert.equal(commissionMatches(sample, "3000"), true);
  assert.equal(commissionMatches(sample, "pacifiko"), true);
  assert.equal(commissionMatches(sample, "AVIANCA"), true);
  assert.equal(commissionMatches(sample, "copa"), false);
  assert.equal(commissionMatches(sample, "  "), true);
  const rows = [sample, row({ splitId: "s2", awb: "729-11111111", client: "Other", airline: "Copa", invoiceNo: "1252" })];
  assert.deepEqual(filterCommissionRows(rows, "1252").map((item) => item.splitId), ["s2"]);
  assert.equal(filterCommissionRows(rows, "").length, 2);
});

test("the month list is the YYYY-MM values in the commissions, newest first", () => {
  assert.deepEqual(commissionMonths([new Date("2026-11-04T00:00:00Z"), "2026-10-31", new Date("2026-11-20T00:00:00Z")]), ["2026-11", "2026-10"]);
  assert.deepEqual(commissionMonths([]), []);
});

test("month and date range compose, and an empty filter keeps every day", () => {
  assert.equal(commissionDateWhere("", "", ""), undefined);
  const october = commissionDateWhere("2026-10", "", "");
  assert.equal(isoDay(october?.gte), "2026-10-01");
  assert.equal(isoDay(october?.lt), "2026-11-01");
  const narrowed = commissionDateWhere("2026-10", "2026-10-15", "2026-10-20");
  assert.equal(isoDay(narrowed?.gte), "2026-10-15");
  assert.equal(isoDay(narrowed?.lt), "2026-10-21");
  const outside = commissionDateWhere("2026-10", "2026-11-01", "");
  assert.equal(isoDay(outside?.gte), "2026-11-01");
  assert.equal(isoDay(outside?.lt), "2026-11-01");
  const open = commissionDateWhere("", "2026-12-01", "2026-12-31");
  assert.equal(isoDay(open?.gte), "2026-12-01");
  assert.equal(isoDay(open?.lt), "2027-01-01");
});

test("paid on keeps a real YYYY-MM-DD day and falls back to today when it is empty", () => {
  assert.equal(parsePaidOn("2026-12-15", "2026-12-22"), "2026-12-15");
  assert.equal(parsePaidOn("", "2026-12-22"), "2026-12-22");
  assert.equal(parsePaidOn("  ", "2026-12-22"), "2026-12-22");
  assert.equal(parsePaidOn("12/15/2026", "2026-12-22"), null);
  assert.equal(parsePaidOn("2026-13-01", "2026-12-22"), null);
  assert.equal(parsePaidOn("2026-02-31", "2026-12-22"), null);
});

test("Inv # prefers the shipment number, then the ACK invoice, then the guía or QuickBooks number", () => {
  assert.equal(resolveInvoiceNo("1252", 3000, "1042", "1042"), "1252");
  assert.equal(resolveInvoiceNo("", 3000, "1042", "1042"), "3000");
  assert.equal(resolveInvoiceNo(null, null, "1042", "999"), "1042");
  assert.equal(resolveInvoiceNo("  ", null, "", "1042"), "1042");
  assert.equal(resolveInvoiceNo(null, null, null, null), "");
});

test("the statement and the CSV name the invoice, the airline and the paid-on day", () => {
  const rows = [row(), row({ splitId: "s2", awb: "729-11111111", invoiceNo: "", paid: true, paidOn: "2026-12-01", commission: 50, clientPaid: false })];
  const statement = commissionStatement("Victor", rows);
  assert.match(statement, /ACK commissions — Victor/);
  assert.match(statement, /2 commissions · \$175\.20/);
  assert.match(statement, /Inv 3000/);
  assert.match(statement, /PACIFIKO/);
  assert.match(statement, /Avianca/);
  assert.match(statement, /paid on 2026-12-01/);
  assert.match(statement, /Total commission: \$175\.20/);
  const csv = commissionCsv(rows);
  const lines = csv.trim().split("\r\n");
  assert.equal(lines[0], "Date,AWB,Client,Airline,Inv #,Client Paid,Profit,%,Commission,Status,Paid On");
  assert.equal(lines[1], "2026-11-04,045-56631411,PACIFIKO,Avianca,3000,Paid,500.78,25,125.2,Owed,");
  assert.equal(lines[2], "2026-11-04,729-11111111,PACIFIKO,Avianca,,Open,500.78,25,50,Paid,2026-12-01");
  assert.equal(commissionTotal(rows), 175.2);
});

test("the Excel export has the same header and invoice number as the CSV", async () => {
  const file = await commissionWorkbook([row({ invoiceNo: "3000" })]);
  assert.ok(file.length > 100);
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file as unknown as ArrayBuffer);
  const sheet = workbook.getWorksheet("Commissions");
  assert.equal(sheet?.getRow(1).getCell(5).value, "Inv #");
  assert.equal(sheet?.getRow(2).getCell(5).value, "3000");
  assert.equal(sheet?.getRow(2).getCell(2).value, "045-56631411");
});
