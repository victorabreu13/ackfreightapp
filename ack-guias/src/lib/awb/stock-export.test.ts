import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { stockWorkbook } from "./stock-export";

test("the stock workbook has a header and one row per number, with the airline and the status", async () => {
  const buffer = await stockWorkbook(
    [
      { awb: "045-56631444", prefix: "045", status: "available" },
      { awb: "729-95048310", prefix: "729", status: "available" },
    ],
    new Map([["045", "LATAM"]]),
    { available: "Available" },
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheet = workbook.getWorksheet("AWB stock")!;
  assert.equal(sheet.rowCount, 3);
  assert.deepEqual((sheet.getRow(1).values as unknown[]).slice(1), ["AWB", "Prefix", "Airline", "Status"]);
  assert.deepEqual((sheet.getRow(2).values as unknown[]).slice(1), ["045-56631444", "045", "LATAM", "Available"]);
  assert.deepEqual((sheet.getRow(3).values as unknown[]).slice(1), ["729-95048310", "729", "", "Available"]);
});
