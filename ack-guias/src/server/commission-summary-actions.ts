"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { commissionSummaryFiltersFrom, commissionSummaryQuery } from "@/lib/guias/commission-summary";
import { loadCommissionSummary } from "@/lib/guias/commission-summary-data";

function text(value: FormDataEntryValue | null): string {
  return String(value ?? "").trim();
}

async function requireFinance() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canViewFinance(user)) redirect("/guias?error=The%20accounting%20is%20only%20for%20the%20accounting");
  return user;
}

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

function backTo(formData: FormData, message: string, kind: "notice" | "error" = "notice"): never {
  const filters = commissionSummaryFiltersFrom(
    {
      mode: text(formData.get("mode")),
      from: text(formData.get("from")),
      to: text(formData.get("to")),
      invoiceFrom: text(formData.get("invoiceFrom")),
      invoiceTo: text(formData.get("invoiceTo")),
    },
    today(),
  );
  redirect(`/guias/commissions/resumen?${commissionSummaryQuery(filters, { [kind]: message })}`);
}

/** Records a payment received from a client, so the summary can show one row per payment. */
export async function recordClientPayment(formData: FormData) {
  const user = await requireFinance();
  const paidOn = text(formData.get("paidOn"));
  const client = text(formData.get("client"));
  const amount = Number(text(formData.get("amount")).replace(/[$,]/g, ""));
  const invoices = text(formData.get("invoices"));
  const reference = text(formData.get("reference"));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) backTo(formData, "Indique la fecha del pago.", "error");
  if (!client) backTo(formData, "Indique el cliente.", "error");
  if (!Number.isFinite(amount) || amount <= 0) backTo(formData, "Indique el monto del pago.", "error");
  if (!invoices) backTo(formData, "Indique las facturas que cubrió el pago.", "error");
  await prisma.clientPayment.create({
    data: { paidOn: day(paidOn), client, amount, invoices, reference: reference || null, createdBy: user.email },
  });
  revalidatePath("/guias/commissions/resumen");
  backTo(formData, "Pago del cliente registrado.");
}

/** Marks or clears an open airline claim on a shipment of the summary. */
export async function setAirlineClaim(formData: FormData) {
  await requireFinance();
  const id = text(formData.get("shipmentId"));
  const open = text(formData.get("open")) === "1";
  const note = text(formData.get("note"));
  const shipment = await prisma.acctShipment.findUnique({ where: { id }, select: { id: true } });
  if (!shipment) backTo(formData, "No se encontró esa guía.", "error");
  await prisma.acctShipment.update({ where: { id }, data: { airlineClaimOpen: open, airlineClaimNote: open ? note || null : null } });
  revalidatePath("/guias/commissions/resumen");
  backTo(formData, open ? "Reclamo con la aerolínea marcado." : "Reclamo cerrado.");
}

/** Saves the real pickup or transfer cost of a trip when the trucking app has not sent it. */
export async function saveTripCosts(formData: FormData) {
  await requireFinance();
  const id = text(formData.get("shipmentId"));
  const pickupRaw = text(formData.get("tripPickupCost"));
  const transferRaw = text(formData.get("tripTransferCost"));
  const pickup = pickupRaw === "" ? null : Number(pickupRaw.replace(/[$,]/g, ""));
  const transfer = transferRaw === "" ? null : Number(transferRaw.replace(/[$,]/g, ""));
  if (pickup != null && (!Number.isFinite(pickup) || pickup < 0)) backTo(formData, "El costo de pickup no es válido.", "error");
  if (transfer != null && (!Number.isFinite(transfer) || transfer < 0)) backTo(formData, "El costo de transfer no es válido.", "error");
  const shipment = await prisma.acctShipment.findUnique({ where: { id }, select: { id: true } });
  if (!shipment) backTo(formData, "No se encontró esa guía.", "error");
  await prisma.acctShipment.update({ where: { id }, data: { tripPickupCost: pickup, tripTransferCost: transfer } });
  revalidatePath("/guias/commissions/resumen");
  backTo(formData, "Costos del viaje guardados.");
}

/**
 * Closes the pending commissions of the summary: each unpaid person split is marked paid, with the date and the check
 * or transfer number, and a payout record keeps the amount of each line.
 */
export async function markSummaryPaid(formData: FormData) {
  const user = await requireFinance();
  const paidOn = text(formData.get("paidOn")) || today();
  const reference = text(formData.get("reference"));
  const method = text(formData.get("method")) === "transfer" ? "transfer" : "check";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) backTo(formData, "Indique la fecha del pago.", "error");
  if (!reference) backTo(formData, "Indique el número de cheque o de transferencia.", "error");
  const filters = commissionSummaryFiltersFrom(
    {
      mode: text(formData.get("mode")),
      from: text(formData.get("from")),
      to: text(formData.get("to")),
      invoiceFrom: text(formData.get("invoiceFrom")),
      invoiceTo: text(formData.get("invoiceTo")),
    },
    today(),
  );
  const summary = await loadCommissionSummary(filters);
  const splitIds = summary.rows.flatMap((row) => row.splitIds);
  if (splitIds.length === 0) backTo(formData, "No hay comisiones pendientes en este resumen.", "error");
  const splits = await prisma.acctSplit.findMany({ where: { id: { in: splitIds }, paid: false }, include: { shipment: { select: { awb: true, id: true } } } });
  const profitOf = new Map(summary.rows.map((row) => [row.shipmentId, row.profit]));
  const payout = await prisma.commissionPayout.create({
    data: {
      paidOn: day(paidOn),
      reference,
      method,
      preparedBy: user.name || user.email,
      lines: {
        create: splits.map((split) => {
          const profit = profitOf.get(split.shipmentId) ?? 0;
          return {
            splitId: split.id,
            shipmentId: split.shipmentId,
            awb: split.shipment.awb,
            payee: split.payee,
            pct: split.pct,
            profit,
            amount: Math.round(profit * split.pct) / 100,
          };
        }),
      },
    },
  });
  await prisma.acctSplit.updateMany({
    where: { id: { in: splits.map((split) => split.id) } },
    data: { paid: true, paidDate: day(paidOn), paidRef: reference, payoutId: payout.id },
  });
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/commissions/resumen");
  revalidatePath("/guias/accounting");
  backTo(formData, `${splits.length} comisiones marcadas como pagadas con ${method === "transfer" ? "transferencia" : "cheque"} ${reference}.`);
}
