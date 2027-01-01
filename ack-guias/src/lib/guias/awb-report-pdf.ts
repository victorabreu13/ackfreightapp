import PDFDocument from "pdfkit";
import { AWB_REPORT_COLUMNS, reportCells, type AwbReportFilters, type AwbReportRow, type AwbReportTotals } from "@/lib/guias/awb-report";

export type AwbReportCompany = {
  name: string;
  address: string;
  phone: string;
  email: string;
  logo: Buffer | null;
};

const money = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
const number = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Landscape AWB report with the ACK letterhead, the date range, the table and the totals. */
export async function renderAwbReportPdf(input: { filters: AwbReportFilters; rows: AwbReportRow[]; totals: AwbReportTotals; company: AwbReportCompany }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", layout: "landscape", margin: 28 });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      doc.info.Title = `AWB report ${input.filters.from} to ${input.filters.to}`;
      if (input.company.logo) {
        try {
          doc.image(input.company.logo, 28, 24, { fit: [110, 42] });
        } catch {
          /* The report still prints without the logo. */
        }
      }
      doc.font("Helvetica-Bold").fontSize(14).fillColor("#111827").text(input.company.name || "ACK TEAM LLC", 150, 26);
      doc.font("Helvetica").fontSize(8).fillColor("#374151").text(input.company.address, 150, 44, { width: 360 });
      const contact = [input.company.phone, input.company.email].filter(Boolean).join(" · ");
      if (contact) doc.text(contact, 150, 64);
      doc.font("Helvetica-Bold").fontSize(12).fillColor("#111827").text("AWB report", 560, 26, { width: 200, align: "right" });
      doc.font("Helvetica").fontSize(9).text(`${input.filters.from} to ${input.filters.to}`, 560, 44, { width: 200, align: "right" });

      const headers = [...AWB_REPORT_COLUMNS];
      const widths = [52, 68, 70, 52, 32, 40, 36, 42, 46, 48, 48, 42, 24, 52, 52, 48];
      let y = 88;
      const drawRow = (cells: Array<string | number>, bold = false, fill?: string) => {
        if (y > 560) {
          doc.addPage();
          y = 36;
        }
        if (fill) doc.rect(28, y - 2, 736, 14).fill(fill);
        let x = 28;
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(6.5).fillColor("#111827");
        cells.forEach((cell, index) => {
          doc.text(String(cell ?? ""), x, y, { width: widths[index] - 3, lineBreak: false });
          x += widths[index];
        });
        y += 14;
      };
      drawRow(headers, true, "#f3f4f6");
      for (const row of input.rows) {
        const cells = reportCells(row).map((cell, index) => {
          if (index === 7 || index === 8 || index === 10 || index === 11) return typeof cell === "number" ? money(cell) : cell;
          if (index === 4 || index === 5 || index === 6) return typeof cell === "number" ? number(cell) : cell;
          return cell;
        });
        drawRow(cells, false, row.overdue || row.negativeProfit || row.chwMismatch ? "#fff1e4" : undefined);
      }
      drawRow(["Total", String(input.totals.awbs), "", "", number(input.totals.pieces), "", number(input.totals.chw), "", money(input.totals.invoiced), "", money(input.totals.airlineCost), money(input.totals.profit), "", "", "", ""], true, "#f3f4f6");
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}
