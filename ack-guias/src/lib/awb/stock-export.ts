import ExcelJS from "exceljs";

export type StockExportRow = { awb: string; prefix: string; status: string };

/** The Excel file of AWB stock numbers: one sheet, one row per number, in the order given. */
export async function stockWorkbook(rows: StockExportRow[], airlineOf: Map<string, string>, statusLabel: Record<string, string>): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("AWB stock");
  sheet.columns = [
    { header: "AWB", key: "awb", width: 18 },
    { header: "Prefix", key: "prefix", width: 8 },
    { header: "Airline", key: "airline", width: 24 },
    { header: "Status", key: "status", width: 12 },
  ];
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  for (const row of rows) {
    sheet.addRow({ awb: row.awb, prefix: row.prefix, airline: airlineOf.get(row.prefix) ?? "", status: statusLabel[row.status] ?? row.status });
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
