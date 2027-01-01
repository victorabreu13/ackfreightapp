import ExcelJS from "exceljs";
import type { CommissionSummary } from "@/lib/guias/commission-summary";

/** The Excel file of the commissions summary: cards, payments, sellers, detail and the guías to review. */
export async function commissionSummaryWorkbook(input: { summary: CommissionSummary; preparedBy: string; preparedOn: string; source: string }): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const title = `ACK TEAM LLC — Resumen de Comisiones (${input.summary.periodLabel})`;

  const resumen = workbook.addWorksheet("Resumen");
  resumen.addRow([title]);
  resumen.addRow([`Fuente: ${input.source}`]);
  resumen.addRow([`Preparado por: ${input.preparedBy}`]);
  resumen.addRow([`Fecha: ${input.preparedOn}`]);
  resumen.addRow([]);
  resumen.addRow(["Guías", "Total facturado", "Costo total", "Profit", "Comisión Victor", "Comisión Pamela", "Parte de ACK", "Guías con costos pendientes"]);
  resumen.addRow([
    input.summary.cards.awbs,
    input.summary.cards.invoiced,
    input.summary.cards.costTotal,
    input.summary.cards.profit,
    input.summary.cards.victor,
    input.summary.cards.pamela,
    input.summary.cards.ack,
    input.summary.cards.pendingCosts,
  ]);
  resumen.getRow(1).font = { bold: true, size: 14 };
  resumen.getRow(6).font = { bold: true };
  resumen.columns = [22, 18, 16, 14, 18, 18, 16, 28].map((width) => ({ width }));

  const pagos = workbook.addWorksheet("Pagos");
  pagos.addRow(["Fecha", "Cliente", "Monto", "Facturas", "Referencia", "Facturado", "Costos", "Profit", "Victor", "Pamela", "ACK", "Origen"]);
  pagos.getRow(1).font = { bold: true };
  for (const row of input.summary.payments) {
    pagos.addRow([row.date, row.client, row.amount, row.invoices, row.reference, row.billed, row.costs, row.profit, row.victor, row.pamela, row.ack, row.derived ? "Agrupado por día de pago" : "Pago registrado"]);
  }
  pagos.columns = [14, 22, 14, 28, 16, 14, 14, 14, 12, 12, 12, 24].map((width) => ({ width }));

  const sellers = workbook.addWorksheet("Vendedores");
  sellers.addRow(["Vendedor", "Guías", "Profit acreditado", "%", "Comisión a pagar"]);
  sellers.getRow(1).font = { bold: true };
  for (const row of input.summary.sellers) sellers.addRow([row.name, row.awbs, row.profit, row.pctLabel, row.commission]);
  sellers.columns = [16, 12, 20, 12, 20].map((width) => ({ width }));

  const detail = workbook.addWorksheet("Detalle");
  const headers = ["Fecha", "AWB", "Cliente", "Factura QB", "CHW", "Facturado", "Aerolínea", "Pickup", "Transfer", "BUP/ULD", "Kope", "Seguro", "Otros", "Costo total", "Profit", "ACK", "Victor", "Pamela", "Andrés", "Justy", "Revisar"];
  detail.addRow(headers);
  detail.getRow(1).font = { bold: true };
  for (const row of input.summary.rows) {
    const line = detail.addRow([
      row.date,
      row.awb,
      row.client,
      row.invoiceNo,
      row.chw,
      row.invoiced,
      row.airlineCost ?? "Pendiente",
      row.pickupCost ?? "Pendiente",
      row.transferCost ?? "Pendiente",
      row.bupCost ?? "Pendiente",
      row.kope,
      row.insurance,
      row.other,
      row.pendingCost ? "Pendiente" : row.costTotal,
      row.profit ?? "Pendiente",
      row.ack ?? "Pendiente",
      row.victor ?? "Pendiente",
      row.pamela ?? "Pendiente",
      row.andres ?? "Pendiente",
      row.justy ?? "Pendiente",
      row.pendingCost ? `Pendiente: faltan ${row.missingCosts.join(", ")}` : row.flags.join(", "),
    ]);
    if (row.flags.length) line.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF1E4" } };
    });
  }
  detail.columns = headers.map((header) => ({ width: Math.max(12, header.length + 2) }));

  const review = workbook.addWorksheet("Revisar");
  review.addRow(["AWB", "Cliente", "Motivo"]);
  review.getRow(1).font = { bold: true };
  for (const row of input.summary.flagged) review.addRow([row.awb, row.client, row.flags.join(", ")]);
  review.columns = [18, 24, 60].map((width) => ({ width }));

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
