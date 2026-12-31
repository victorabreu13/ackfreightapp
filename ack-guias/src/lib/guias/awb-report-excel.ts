import ExcelJS from "exceljs";
import { AWB_REPORT_COLUMNS, reportCells, type AwbReportFilters, type AwbReportRow, type AwbReportTotals } from "@/lib/guias/awb-report";

/** The Excel file of the AWB report: the letterhead, one row per AWB, and the totals. */
export async function awbReportWorkbook(rows: AwbReportRow[], totals: AwbReportTotals, filters: AwbReportFilters): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("AWB report");
  sheet.addRow(["ACK TEAM LLC"]);
  sheet.addRow([`AWB report ${filters.from} to ${filters.to}`]);
  sheet.addRow([]);
  sheet.addRow([...AWB_REPORT_COLUMNS]);
  sheet.getRow(1).font = { bold: true, size: 14 };
  sheet.getRow(4).font = { bold: true };
  for (const row of rows) sheet.addRow(reportCells(row));
  const total = sheet.addRow(["Total", totals.awbs, "", "", totals.pieces, "", totals.chw, "", totals.invoiced, "", totals.airlineCost, totals.profit]);
  total.font = { bold: true };
  sheet.columns = AWB_REPORT_COLUMNS.map((header) => ({ width: Math.max(12, header.length + 2) }));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
