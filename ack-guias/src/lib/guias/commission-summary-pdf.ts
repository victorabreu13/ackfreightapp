import PDFDocument from "pdfkit";
import { moneyOrPending, type CommissionSummary } from "@/lib/guias/commission-summary";

export type SummaryCompany = { name: string; address: string; phone: string; email: string; logo: Buffer | null };

const money = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);

/** Landscape commissions summary: letterhead, cards, payments, sellers, detail and the guías to review. */
export async function renderCommissionSummaryPdf(input: {
  summary: CommissionSummary;
  company: SummaryCompany;
  preparedBy: string;
  preparedOn: string;
  source: string;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", layout: "landscape", margin: 28 });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      const title = `ACK TEAM LLC — Resumen de Comisiones (${input.summary.periodLabel})`;
      doc.info.Title = title;
      if (input.company.logo) {
        try {
          doc.image(input.company.logo, 28, 22, { fit: [100, 38] });
        } catch {
          /* The summary still prints without the logo. */
        }
      }
      doc.font("Helvetica-Bold").fontSize(13).fillColor("#111827").text(input.company.name || "ACK TEAM LLC", 140, 24);
      doc.font("Helvetica").fontSize(8).fillColor("#374151").text(input.company.address, 140, 40, { width: 340 });
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#111827").text(title, 28, 68, { width: 736 });
      doc.font("Helvetica").fontSize(8).fillColor("#374151").text(`Fuente: ${input.source}    Preparado por: ${input.preparedBy}    Fecha: ${input.preparedOn}`, 28, 86);

      const cards = [
        ["Guías", String(input.summary.cards.awbs)],
        ["Total facturado", money(input.summary.cards.invoiced)],
        ["Costo total", money(input.summary.cards.costTotal)],
        ["Profit", money(input.summary.cards.profit)],
        ["Comisión Victor", money(input.summary.cards.victor)],
        ["Comisión Pamela", money(input.summary.cards.pamela)],
        ["Parte de ACK", money(input.summary.cards.ack)],
        ["Guías con costos pendientes", String(input.summary.cards.pendingCosts)],
      ];
      cards.forEach((card, index) => {
        const x = 28 + (index % 8) * 92;
        const y = 104;
        doc.roundedRect(x, y, 88, 36, 3).fill("#f3f4f6");
        doc.fillColor("#6b7280").font("Helvetica").fontSize(6).text(card[0], x + 4, y + 4, { width: 80 });
        doc.fillColor("#111827").font("Helvetica-Bold").fontSize(8).text(card[1], x + 4, y + 18, { width: 80 });
      });

      let y = 152;
      const ensure = (need: number) => {
        if (y + need > 560) {
          doc.addPage();
          y = 36;
        }
      };
      const heading = (text: string) => {
        ensure(22);
        doc.font("Helvetica-Bold").fontSize(10).fillColor("#111827").text(text, 28, y);
        y += 16;
      };
      const table = (headers: string[], widths: number[], lines: string[][], fills?: Array<string | undefined>) => {
        const draw = (cells: string[], bold: boolean, fill?: string) => {
          ensure(14);
          if (fill) doc.rect(28, y - 2, widths.reduce((sum, width) => sum + width, 0), 13).fill(fill);
          let x = 28;
          doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(6.5).fillColor("#111827");
          cells.forEach((cell, index) => {
            doc.text(cell, x, y, { width: widths[index] - 3, lineBreak: false });
            x += widths[index];
          });
          y += 13;
        };
        draw(headers, true, "#e5e7eb");
        lines.forEach((line, index) => draw(line, false, fills?.[index]));
        y += 8;
      };

      heading("Resumen por factura / pago del cliente");
      table(
        ["Fecha", "Cliente", "Monto", "Facturas", "Ref.", "Facturado", "Costos", "Profit", "Victor", "Pamela", "ACK"],
        [58, 96, 62, 120, 58, 64, 62, 60, 56, 56, 56],
        input.summary.payments.map((row) => [row.date, row.client, money(row.amount), row.invoices || "—", row.derived ? "Agrupado" : row.reference || "Pago", money(row.billed), money(row.costs), money(row.profit), money(row.victor), money(row.pamela), money(row.ack)]),
      );

      heading("Resumen por vendedor");
      table(
        ["Vendedor", "Guías", "Profit acreditado", "%", "Comisión a pagar"],
        [120, 70, 120, 70, 120],
        input.summary.sellers.map((row) => [row.name, String(row.awbs), money(row.profit), row.pctLabel, money(row.commission)]),
      );

      heading("Detalle por guía");
      const detailHeaders = ["Fecha", "AWB", "Cliente", "Factura", "CHW", "Facturado", "Aerolínea", "Pickup", "Transfer", "BUP/ULD", "Kope", "Seguro", "Otros", "Costo", "Profit", "ACK", "Victor", "Pamela"];
      const detailWidths = [48, 62, 70, 42, 32, 48, 46, 40, 42, 42, 36, 38, 36, 42, 42, 38, 40, 40];
      table(
        detailHeaders,
        detailWidths,
        input.summary.rows.map((row) => [
          row.date,
          row.awb,
          row.client,
          row.invoiceNo,
          String(row.chw),
          money(row.invoiced),
          moneyOrPending(row.airlineCost),
          moneyOrPending(row.pickupCost),
          moneyOrPending(row.transferCost),
          moneyOrPending(row.bupCost),
          money(row.kope),
          money(row.insurance),
          money(row.other),
          row.pendingCost ? "Pendiente" : money(row.costTotal),
          row.profit == null ? "Pendiente" : money(row.profit),
          row.ack == null ? "Pendiente" : money(row.ack),
          row.victor == null ? "Pendiente" : money(row.victor),
          row.pamela == null ? "Pendiente" : money(row.pamela),
        ]),
        input.summary.rows.map((row) => (row.flags.length ? "#fff1e4" : undefined)),
      );

      heading("Guías a revisar");
      if (input.summary.flagged.length === 0) {
        doc.font("Helvetica").fontSize(8).fillColor("#374151").text("Ninguna guía de este resumen tiene costo faltante, profit negativo, reclamo abierto o diferencia con QuickBooks.", 28, y);
      } else {
        table(
          ["AWB", "Cliente", "Motivo"],
          [90, 160, 400],
          input.summary.flagged.map((row) => [row.awb, row.client, row.flags.join(", ")]),
          input.summary.flagged.map(() => "#fff1e4"),
        );
      }
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}
