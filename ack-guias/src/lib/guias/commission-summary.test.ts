import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { allocateArmadoCosts, armadoAwbKey, armadoRowsFromValues } from "@/lib/guias/armado-uld";
import {
  buildCommissionSummary,
  commissionSummaryFiltersFrom,
  detailFromSource,
  filterSummarySources,
  type SummarySource,
} from "@/lib/guias/commission-summary";
import { commissionSummaryWorkbook } from "@/lib/guias/commission-summary-excel";
import { renderCommissionSummaryPdf } from "@/lib/guias/commission-summary-pdf";

function source(over: Partial<SummarySource> = {}): SummarySource {
  return {
    shipmentId: "s1",
    guiaId: "g1",
    date: "2026-12-10",
    clientPaidDate: "2026-12-12",
    awb: "045-55453786",
    client: "PACIFIKO",
    invoiceNo: "3001",
    chw: 100,
    invoiced: 500,
    airline: "LATAM",
    bup: true,
    uldText: "1×PAG",
    pickupNeeded: true,
    transferNeeded: true,
    kopeInCost: true,
    kopeHandling: 10,
    insuranceCost: 5,
    otherCost: 0,
    airlineInvoiceTotal: 200,
    airCostManual: null,
    tripPickupCost: 40,
    pickupCostManual: null,
    tripTransferCost: 30,
    transferCostManual: null,
    handlingCostManual: null,
    airlineClaimOpen: false,
    qboChargeableWeight: 100,
    qboDocNumber: "3001",
    invoiceAmount: 500,
    qbInvoiceTotal: null,
    bupCostManual: null,
    clientPaid: true,
    splits: [
      { id: "ack", payee: "ACK", pct: 55, paid: false, house: true },
      { id: "v", payee: "Victor", pct: 35, paid: false, house: false },
      { id: "p", payee: "Pamela", pct: 10, paid: false, house: false },
    ],
    ...over,
  };
}

test("only client-paid guías with a pending commission enter the date range", () => {
  const filters = commissionSummaryFiltersFrom({ from: "2026-12-01", to: "2026-12-31" }, "2026-12-31");
  const rows = filterSummarySources(
    [
      source(),
      source({ shipmentId: "s2", clientPaid: false }),
      source({ shipmentId: "s3", splits: [{ id: "v", payee: "Victor", pct: 35, paid: true, house: false }] }),
      source({ shipmentId: "s4", clientPaidDate: "2026-11-01" }),
    ],
    filters,
  );
  assert.deepEqual(rows.map((row) => row.shipmentId), ["s1"]);
});

test("an invoice range keeps the invoices between the two numbers", () => {
  const filters = commissionSummaryFiltersFrom({ mode: "invoices", invoiceFrom: "3000", invoiceTo: "3002" }, "2026-12-31");
  const rows = filterSummarySources([source(), source({ shipmentId: "s2", invoiceNo: "3010" })], filters);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.invoiceNo, "3001");
});

test("a missing real cost is flagged and the configuration cost is not used", () => {
  const row = detailFromSource(source({ airlineInvoiceTotal: null, tripPickupCost: null, tripTransferCost: null }), undefined);
  assert.equal(row.airlineCost, null);
  assert.equal(row.pickupCost, null);
  assert.equal(row.bupCost, null);
  assert.ok(row.flags.includes("costo faltante"));
  assert.equal(row.pendingCost, true);
  assert.equal(row.profit, null);
  assert.equal(row.victor, null);
  assert.deepEqual(row.missingCosts, ["aerolínea", "pickup", "transfer", "BUP"]);
  assert.equal(row.kope, 10);
});

test("a pending guía stays out of the commission totals", () => {
  const filters = commissionSummaryFiltersFrom({ from: "2026-12-01", to: "2026-12-31" }, "2026-12-31");
  const summary = buildCommissionSummary({
    filters,
    sources: [source(), source({ shipmentId: "s2", awb: "045-52890762", invoiceNo: "2588", airlineInvoiceTotal: null })],
    armado: new Map([["04555453786", { awb: "04555453786", cost: 60, ulds: ["A"] }]]),
    payments: [],
  });
  assert.equal(summary.cards.pendingCosts, 1);
  assert.equal(summary.cards.profit, 155);
  assert.equal(summary.rows.find((row) => row.awb === "045-52890762")?.profit, null);
});

test("profit uses the QuickBooks total, including every charge", () => {
  const row = detailFromSource(source({ invoiced: 1275, qbInvoiceTotal: 1638, chw: 850, kopeHandling: 85 }), { awb: "04555453786", cost: 60, ulds: ["A"] });
  assert.equal(row.invoiced, 1638);
  assert.equal(row.kope, 85);
  assert.equal(row.pendingCost, false);
  // costs 200 + 40 + 30 + 60 + 85 + 5 = 420; profit 1218
  assert.equal(row.profit, 1218);
});

test("profit uses the real costs, and Victor and Pamela take their share", () => {
  const row = detailFromSource(source(), { awb: "04555453786", cost: 60, ulds: ["69846-R7"] });
  // 200 + 40 + 30 + 60 + 10 + 5 = 345; profit 155
  assert.equal(row.costTotal, 345);
  assert.equal(row.profit, 155);
  assert.equal(row.victor, 54.25);
  assert.equal(row.pamela, 15.5);
  assert.equal(row.ack, 85.25);
  assert.deepEqual(row.flags, []);
});

test("negative profit, an open claim and a QuickBooks difference are flagged", () => {
  const row = detailFromSource(
    source({ invoiced: 100, airlineClaimOpen: true, qboChargeableWeight: 80, invoiceAmount: 90 }),
    { awb: "04555453786", cost: 60, ulds: [] },
  );
  assert.ok(row.profit != null && row.profit < 0);
  assert.ok(row.flags.includes("profit negativo"));
  assert.ok(row.flags.includes("reclamo abierto"));
  assert.ok(row.flags.includes("diferencia QuickBooks"));
});

test("a pallet shared by two AWBs is split by chargeable weight", () => {
  const rows = armadoRowsFromValues([
    ["ID", "Fecha", "Nombre", "Servicio", "AWB", "ULD #", "Tipo ULD", "Nota", "COST"],
    ["1", "12/10/2026", "DAVID", "BUP", "045-55453786", "69846-R7", "PAG", "", "60"],
    ["2", "12/10/2026", "ALAIN", "BUP", "4555453812", "69846-R7", "PAG", "", "60"],
  ]);
  assert.equal(armadoAwbKey("4555453812"), "04555453812");
  const shares = allocateArmadoCosts(rows, (awb) => (awb === "04555453786" ? 100 : 300));
  assert.equal(shares.get("04555453786")?.cost, 15);
  assert.equal(shares.get("04555453812")?.cost, 45);
});

test("the summary groups a recorded payment and lists every seller", () => {
  const filters = commissionSummaryFiltersFrom({ from: "2026-12-01", to: "2026-12-31" }, "2026-12-31");
  const summary = buildCommissionSummary({
    filters,
    sources: [source(), source({ shipmentId: "s2", awb: "045-55453812", invoiceNo: "3002", client: "JUSTINE", splits: [
      { id: "ack2", payee: "ACK", pct: 50, paid: false, house: true },
      { id: "j", payee: "Justy", pct: 25, paid: false, house: false },
      { id: "a", payee: "Andres", pct: 25, paid: false, house: false },
    ] })],
    armado: new Map([
      ["04555453786", { awb: "04555453786", cost: 60, ulds: ["A"] }],
      ["04555453812", { awb: "04555453812", cost: 60, ulds: ["B"] }],
    ]),
    payments: [{ paidOn: "2026-12-12", client: "PACIFIKO", amount: 500, invoices: "3001", reference: "TR-1" }],
  });
  assert.equal(summary.cards.awbs, 2);
  assert.equal(summary.payments.some((row) => row.reference === "TR-1" && row.derived === false), true);
  assert.equal(summary.sellers.find((row) => row.name === "Victor")?.commission, 54.25);
  assert.equal(summary.sellers.find((row) => row.name === "Justy")?.awbs, 1);
  assert.equal(summary.sellers.find((row) => row.name === "Andrés")?.pctLabel, "25%");
});

test("PDF and Excel carry the title, the sellers and the detail", async () => {
  const filters = commissionSummaryFiltersFrom({ from: "2026-12-01", to: "2026-12-31" }, "2026-12-31");
  const summary = buildCommissionSummary({
    filters,
    sources: [source()],
    armado: new Map([["04555453786", { awb: "04555453786", cost: 60, ulds: ["A"] }]]),
    payments: [],
  });
  const pdf = await renderCommissionSummaryPdf({
    summary,
    preparedBy: "Andres Alvarado",
    preparedOn: "2026-12-31",
    source: "ACK Guías",
    company: { name: "ACK TEAM LLC", address: "Doral", phone: "", email: "", logo: null },
  });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const file = await commissionSummaryWorkbook({ summary, preparedBy: "Andres Alvarado", preparedOn: "2026-12-31", source: "ACK Guías" });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(file as unknown as ArrayBuffer);
  assert.match(String(book.getWorksheet("Resumen")?.getRow(1).getCell(1).value), /Resumen de Comisiones/);
  assert.equal(book.getWorksheet("Vendedores")?.getRow(2).getCell(1).value, "Victor");
  assert.equal(book.getWorksheet("Detalle")?.getRow(2).getCell(2).value, "045-55453786");
});
