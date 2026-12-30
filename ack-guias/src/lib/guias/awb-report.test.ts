import assert from "node:assert/strict";
import test from "node:test";
import { awbReportFiltersFrom, filterAwbReport, rowFromSource, totalsOfReport, type AwbReportSource } from "@/lib/guias/awb-report";
import { awbReportWorkbook } from "@/lib/guias/awb-report-excel";
import { renderAwbReportPdf } from "@/lib/guias/awb-report-pdf";
import ExcelJS from "exceljs";

const today = "2026-12-15";

function source(over: Partial<AwbReportSource> = {}): AwbReportSource {
  return {
    id: "g1",
    date: "2026-12-15",
    awb: "045-56631411",
    client: "PACIFIKO",
    route: "MIA-GUA",
    airline: "LATAM",
    pieces: 10,
    gross: 200,
    chw: 220,
    agreedRate: 1.5,
    invoiced: 400,
    invoiceNo: "3001",
    airlineCost: 250,
    profit: 150,
    dg: false,
    aesItn: "X1",
    bookedBy: "Ana",
    status: "issued",
    issuedAt: new Date("2026-12-15T12:00:00Z"),
    createdAt: new Date("2026-12-15T10:00:00Z"),
    invoiceNumber: "3001",
    paid: false,
    qboChargeableWeight: 220,
    chwChangedAfterInvoice: false,
    ...over,
  };
}

test("a single day uses the same from and to, and optional filters stay empty", () => {
  assert.deepEqual(awbReportFiltersFrom({ from: "2026-12-10" }, today), {
    from: "2026-12-10",
    to: "2026-12-10",
    client: "",
    route: "",
    airline: "",
    status: "",
  });
});

test("the report keeps only the rows of the dates and the filters, and totals them", () => {
  const rows = [
    rowFromSource(source()),
    rowFromSource(source({ id: "g2", date: "2026-12-16", client: "IVI", route: "MIA-BOG", airline: "AVI", invoiceNo: "", invoiceNumber: null, invoiced: null, profit: -20, airlineCost: 80 })),
    rowFromSource(source({ id: "g3", date: "2026-12-15", status: "draft", invoiceNo: "", invoiceNumber: null, paid: false })),
  ];
  const filters = awbReportFiltersFrom({ from: "2026-12-15", to: "2026-12-15", client: "paci", status: "issued" }, today);
  const shown = filterAwbReport(rows, filters);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]?.awb, "045-56631411");
  const totals = totalsOfReport(shown);
  assert.deepEqual(totals, { awbs: 1, pieces: 10, chw: 220, invoiced: 400, airlineCost: 250, profit: 150 });
});

test("issued without invoice after 24 hours is marked, and a CHW difference is marked", () => {
  const late = rowFromSource(
    source({ invoiceNo: "", invoiceNumber: null, issuedAt: new Date("2026-12-10T00:00:00Z"), qboChargeableWeight: 200 }),
    new Date("2026-12-15T00:00:00Z"),
  );
  assert.equal(late.uninvoiced, true);
  assert.equal(late.overdue, true);
  assert.equal(late.chwMismatch, true);
});

test("PDF and Excel downloads include the filtered rows and the totals", async () => {
  const rows = [rowFromSource(source()), rowFromSource(source({ id: "g2", awb: "729-95048310", client: "IVI", pieces: 4, chw: 40, invoiced: 90, airlineCost: 50, profit: 40 }))];
  const filters = awbReportFiltersFrom({ from: "2026-12-15", to: "2026-12-15", client: "PACIFIKO" }, today);
  const shown = filterAwbReport(rows, filters);
  const pdf = await renderAwbReportPdf({
    filters,
    rows: shown,
    totals: totalsOfReport(shown),
    company: { name: "ACK TEAM LLC", address: "6550 NW 97th Ave Suite 220, Doral FL 33178", phone: "", email: "ops@ackfreight.com", logo: null },
  });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.length > 800);

  const excel = await awbReportWorkbook(shown, totalsOfReport(shown), filters);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(excel as unknown as ArrayBuffer);
  const sheet = book.getWorksheet("AWB report");
  assert.ok(sheet);
  assert.equal(sheet?.getRow(5).getCell(2).value, "045-56631411");
  assert.equal(sheet?.getRow(6).getCell(1).value, "Total");
  assert.equal(sheet?.rowCount, 6);
});
