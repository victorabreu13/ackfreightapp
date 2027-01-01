import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { matchSalesInvoices, parseSalesByCustomerDetail, rowsFromCsv } from "@/lib/guias/qb-sales-import";

/** A small Sales by Customer Detail export, in the grouped layout QuickBooks writes. */
async function sampleWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Sales by Customer Detail");
  sheet.addRow(["ACK TEAM LLC"]);
  sheet.addRow(["Sales by Customer Detail"]);
  sheet.addRow(["December 2026"]);
  sheet.addRow([]);
  sheet.addRow(["", "Date", "Transaction type", "Num", "Product/Service", "Memo/Description", "Qty", "Sales price", "Amount"]);
  sheet.addRow(["Pacifiko"]);
  sheet.addRow(["", "12/15/2026", "Invoice", "2588", "AIRFREIGHT", "MIA-GUA AWB 045-52890762", 850, 1.58, 1343]);
  sheet.addRow(["", "12/15/2026", "Invoice", "2588", "PICKUP", "Pickup Pacifiko", 1, 75, 75]);
  sheet.addRow(["", "12/15/2026", "Invoice", "2588", "HANDLING", "Handling 475 kg", 475, 0.2, 95]);
  sheet.addRow(["", "12/15/2026", "Invoice", "2588", "AIRPORT TRANSFER", "Transfer", 1, 75, 75]);
  sheet.addRow(["", "12/15/2026", "Invoice", "2588", "AWB", "AWB fee", 1, 50, 50]);
  sheet.addRow(["Total for Pacifiko", "", "", "", "", "", "", "", 1638]);
  sheet.addRow(["Otro cliente"]);
  sheet.addRow(["", "12/16/2026", "Invoice", "2599", "AIRFREIGHT", "AWB 045-00000000", 10, 2, 20]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

test("Sales by Customer Detail keeps every line and the invoice total", async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await sampleWorkbook()) as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[0];
  const rows: unknown[][] = [];
  sheet.eachRow((row) => rows.push(Array.isArray(row.values) ? row.values.slice(1) : []));
  const groups = parseSalesByCustomerDetail(rows);
  const invoice = groups.find((group) => group.invoiceNo === "2588");
  assert.ok(invoice);
  assert.equal(invoice?.customer, "Pacifiko");
  assert.equal(invoice?.awb, "045-52890762");
  assert.equal(invoice?.lines.length, 5);
  assert.equal(invoice?.total, 1638);
  assert.deepEqual(
    invoice?.lines.map((line) => [line.product, line.qty, line.rate, line.amount]),
    [
      ["AIRFREIGHT", 850, 1.58, 1343],
      ["PICKUP", 1, 75, 75],
      ["HANDLING", 475, 0.2, 95],
      ["AIRPORT TRANSFER", 1, 75, 75],
      ["AWB", 1, 50, 50],
    ],
  );
});

test("an invoice matches by number, and a row with no AWB and no invoice stays unmatched", async () => {
  const csv = [
    "Customer,Date,Transaction type,Num,Product/Service,Memo/Description,Qty,Sales price,Amount",
    "Pacifiko,12/15/2026,Invoice,2588,AIRFREIGHT,MIA-GUA AWB 045-52890762,850,1.58,1343.00",
    "Pacifiko,12/15/2026,Invoice,2588,PICKUP,,1,75,75.00",
    "Pacifiko,12/15/2026,Invoice,2588,HANDLING,,475,0.20,95.00",
    "Pacifiko,12/15/2026,Invoice,2588,AIRPORT TRANSFER,,1,75,75.00",
    "Pacifiko,12/15/2026,Invoice,2588,AWB,,1,50,50.00",
    "Nadie,12/16/2026,Invoice,9999,PICKUP,sin guia,1,10,10.00",
  ].join("\n");
  const groups = parseSalesByCustomerDetail(rowsFromCsv(csv));
  const { matched, unmatched } = matchSalesInvoices(groups, [
    { guiaId: "g1", shipmentId: "s1", awb: "045-52890762", invoiceNos: ["2588"] },
  ]);
  assert.equal(matched.length, 1);
  assert.equal(matched[0]?.by, "invoice");
  assert.equal(matched[0]?.group.total, 1638);
  assert.equal(unmatched.length, 1);
  assert.equal(unmatched[0]?.invoiceNo, "9999");
});

test("a memo with the AWB matches when the invoice number is not stored yet", () => {
  const groups = parseSalesByCustomerDetail(
    rowsFromCsv("Date,Transaction type,Num,Memo/Description,Amount\n12/15/2026,Invoice,2588,AWB 045-52890762,1638\n"),
  );
  const { matched } = matchSalesInvoices(groups, [{ guiaId: "g1", shipmentId: "s1", awb: "04552890762", invoiceNos: [] }]);
  assert.equal(matched[0]?.by, "awb");
});
