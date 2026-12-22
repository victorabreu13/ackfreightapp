import ExcelJS from "exceljs";
import { COMMISSION_EXPORT_HEADERS, commissionExportRows, type CommissionListRow } from "@/lib/guias/commission-list";

/** The Excel file of the chosen commissions: one sheet, one row per commission. */
export async function commissionWorkbook(rows: CommissionListRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Commissions");
  sheet.columns = COMMISSION_EXPORT_HEADERS.map((header) => ({
    header,
    key: header,
    width: header === "Client" || header === "Airline" ? 22 : header === "AWB" ? 16 : 12,
  }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  for (const cells of commissionExportRows(rows)) {
    sheet.addRow(Object.fromEntries(COMMISSION_EXPORT_HEADERS.map((header, index) => [header, cells[index]])));
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
