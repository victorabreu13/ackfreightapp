"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canViewFinance, isAdmin } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { shipmentsFromCsv } from "@/lib/guias/acct-import";
import { applyClientSplits, createAcctForGuia, mergeDuplicate, missingFromCommissions, recalcShipment, removeOrphanShipment } from "@/lib/guias/acct-service";
import { planShipmentEdit, type EditInput } from "@/lib/guias/commission-edit";
import { planManualCommission, type ManualCommissionInput } from "@/lib/guias/manual-commission";
import { parsePaidOn } from "@/lib/guias/commission-list";
import { createInvoiceForGuia } from "@/lib/guias/invoice-service";

function text(value: FormDataEntryValue | null): string {
  return String(value ?? "").trim();
}

async function requireFinance() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canViewFinance(user)) redirect("/guias?error=The%20accounting%20is%20only%20for%20the%20accounting");
  return user;
}

const day = (value: string | null) => (value ? new Date(`${value}T00:00:00.000Z`) : null);

/**
 * Loads the Shipments tab of the Google Sheet, saved as CSV. A shipment already loaded (same id in the Sheet) is
 * updated, so loading the file again does not repeat anything.
 */
export async function importShipments(formData: FormData) {
  await requireFinance();
  const back = (message: string, kind: "notice" | "error" = "notice"): never => redirect(`/guias/accounting?${kind}=${encodeURIComponent(message)}`);
  const file = formData.get("csv");
  if (!(file instanceof File) || file.size === 0) back("Choose the CSV file of the Shipments tab.", "error");
  if ((file as File).size > 8_000_000) back("That file is too big for a shipments CSV.", "error");
  const content = await (file as File).text();
  const { shipments, skipped } = shipmentsFromCsv(content);
  if (shipments.length === 0) back("No shipment was found in that file. It should be the Shipments tab saved as CSV.", "error");
  for (let from = 0; from < shipments.length; from += 25) {
    await prisma.$transaction(
      shipments.slice(from, from + 25).flatMap((shipment) => {
        const { splits, updatedAt: _updatedAt, date, ...rest } = shipment;
        void _updatedAt;
        const data = { ...rest, date: day(date) as Date, source: "import" };
        return [
          prisma.acctShipment.upsert({ where: { legacyId: shipment.legacyId }, update: data, create: data }),
          prisma.acctSplit.deleteMany({ where: { shipment: { legacyId: shipment.legacyId } } }),
        ];
      }),
    );
    // The splits go in after their shipment exists, so a failed batch never leaves a shipment half loaded.
    for (const shipment of shipments.slice(from, from + 25)) {
      const found = await prisma.acctShipment.findUnique({ where: { legacyId: shipment.legacyId }, select: { id: true } });
      if (!found) continue;
      if (shipment.splits.length) {
        await prisma.acctSplit.createMany({ data: shipment.splits.map((split) => ({ shipmentId: found.id, payee: split.payee, pct: split.pct, paid: split.paid, paidDate: day(split.paidDate) })) });
      }
    }
  }
  revalidatePath("/guias/accounting");
  revalidatePath("/guias/commissions");
  const left = skipped.length ? ` Left out: ${skipped.map((item) => `${item.awb || "a row"} (${item.reason})`).join("; ")}.` : "";
  back(`${shipments.length} shipments loaded.${left}`);
}

/**
 * Marks whether the client has paid the invoice of a shipment. A commission is owed once the client pays. Without a value
 * it flips what is there, so one click on Open marks it paid and one click on Paid opens it again.
 */
export async function setClientPaid(formData: FormData) {
  await requireFinance();
  const id = text(formData.get("id"));
  const wanted = text(formData.get("paid"));
  const current = await prisma.acctShipment.findUnique({ where: { id }, select: { clientPaid: true } });
  if (!current) redirect("/guias/accounting?error=That%20shipment%20was%20not%20found");
  const paid = wanted ? wanted === "1" : !current.clientPaid;
  const returnTo = text(formData.get("returnTo")) || "/guias/accounting";
  await prisma.acctShipment.update({ where: { id }, data: { clientPaid: paid, clientPaidDate: paid ? new Date() : null } });
  revalidatePath("/guias/accounting");
  revalidatePath("/guias/commissions");
  redirect(returnTo.startsWith("/guias/") ? returnTo : "/guias/accounting");
}

/**
 * Adds a commission by hand: a shipment of its own, with the profit the commission is taken from and the share of each person.
 * The profit is kept as an other charge, so the totals add up and the commissions list shows it like any other. Only for administrators.
 */
export async function addManualCommission(input: ManualCommissionInput): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireFinance();
  // Only the administrators add commissions by hand.
  if (!isAdmin(user)) return { ok: false, error: "Only the administrators can add a commission by hand." };
  const [people, clients] = await Promise.all([prisma.acctPerson.findMany({ select: { name: true } }), prisma.acctClient.findMany({ select: { name: true } })]);
  const plan = planManualCommission(input, people.map((person) => person.name), clients.map((client) => client.name));
  if ("error" in plan) return { ok: false, error: plan.error };
  const { shipment, splits } = plan;
  await prisma.acctShipment.create({
    data: {
      date: day(shipment.date) as Date,
      client: shipment.client,
      awb: shipment.awb,
      airline: "",
      dest: "",
      invoiceNo: shipment.invoiceNo,
      clientPaid: shipment.clientPaid,
      clientPaidDate: shipment.clientPaid ? day(shipment.date) : null,
      otherSold: shipment.profit,
      invoiced: shipment.profit,
      costTotal: 0,
      profit: shipment.profit,
      note: shipment.note,
      source: "manual",
      manualFields: "otherSold",
      splits: { create: splits.map((split) => ({ payee: split.payee, pct: split.pct })) },
    },
  });
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/accounting");
  return { ok: true };
}

/**
 * Corrects the amounts of one shipment by hand: what each rubro cost and what it was sold for, the invoice total and number,
 * the note and the percentage of each person. The totals, the profit and so the commissions follow. The columns changed are
 * remembered as typed by hand, so a trip price shared out again never overwrites them.
 */
export async function saveShipmentAmounts(shipmentId: string, input: EditInput): Promise<{ ok: true; profit: number } | { ok: false; error: string }> {
  await requireFinance();
  const shipment = await prisma.acctShipment.findUnique({ where: { id: shipmentId }, include: { splits: true } });
  if (!shipment) return { ok: false, error: "That shipment was not found." };
  const plan = planShipmentEdit(shipment, shipment.splits.map((split) => ({ id: split.id, pct: split.pct })), input);
  if ("error" in plan) return { ok: false, error: plan.error };
  await prisma.$transaction([
    prisma.acctShipment.update({ where: { id: shipmentId }, data: plan.data }),
    ...plan.splitUpdates.map((split) => prisma.acctSplit.update({ where: { id: split.id }, data: { pct: split.pct } })),
  ]);
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/accounting");
  return { ok: true, profit: plan.totals.profit };
}

/** Works one shipment out again with the rules its client has now (for an AWB issued before the client was configured). */
export async function recalcShipmentAction(shipmentId: string): Promise<{ ok: true; notes: string[] } | { ok: false; error: string }> {
  await requireFinance();
  const result = await recalcShipment(shipmentId);
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/accounting");
  return result;
}

/** Makes the draft invoice of a shipment that has none, from its numbers as they are now. */
export async function createInvoiceForShipment(shipmentId: string): Promise<{ ok: true; number: number } | { ok: false; error: string }> {
  await requireFinance();
  const shipment = await prisma.acctShipment.findUnique({ where: { id: shipmentId }, select: { guiaId: true } });
  if (!shipment?.guiaId) return { ok: false, error: "This shipment did not come from an AWB of the system, so it has no invoice to make." };
  const result = await createInvoiceForGuia(shipment.guiaId);
  revalidatePath("/guias/invoices");
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/accounting");
  if (result.number != null) return { ok: true, number: result.number };
  return { ok: false, error: result.note ?? "The invoice was not made." };
}

/**
 * Catches up the AWBs that were issued without an invoice: for each shipment chosen, its client is worked out again with
 * the rules it has now (unless that is turned off) and its draft invoice is made. A client that is still to configure is
 * skipped, since its rules are not set yet.
 */
export async function createPendingInvoices(formData: FormData) {
  await requireFinance();
  const ids = formData.getAll("shipmentId").map(String);
  const recalc = text(formData.get("recalc")) === "1";
  const back = (message: string, kind: "notice" | "error" = "notice"): never => redirect(`/guias/accounting?${kind}=${encodeURIComponent(message)}`);
  if (ids.length === 0) back("Choose at least one shipment.", "error");
  const shipments = await prisma.acctShipment.findMany({ where: { id: { in: ids }, guiaId: { not: null }, OR: [{ invoiceNo: null }, { invoiceNo: "" }] }, orderBy: { date: "asc" } });
  const pending = await prisma.acctClient.findMany({ where: { needsSetup: true }, select: { name: true } });
  const toConfigure = new Set(pending.map((client) => client.name));
  let made = 0;
  const skipped: string[] = [];
  for (const shipment of shipments) {
    if (toConfigure.has(shipment.client)) {
      skipped.push(`${shipment.awb} (configure ${shipment.client} first)`);
      continue;
    }
    try {
      if (recalc) {
        const worked = await recalcShipment(shipment.id);
        if (!worked.ok) {
          skipped.push(`${shipment.awb} (${worked.error})`);
          continue;
        }
      }
      const result = await createInvoiceForGuia(shipment.guiaId as string);
      if (result.created) made += 1;
      else skipped.push(`${shipment.awb} (${result.number != null ? `it already has invoice #${result.number}` : (result.note ?? "no invoice")})`);
    } catch (error) {
      console.error("pending invoice", shipment.awb, error);
      skipped.push(`${shipment.awb} (error)`);
    }
  }
  revalidatePath("/guias/invoices");
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/accounting");
  back(`${made} draft invoices made.${skipped.length ? ` Left out: ${skipped.join("; ")}.` : ""} Review them in Invoices before sending.`);
}

/**
 * Brings to the commissions what did not reach them: the issued AWBs with no accounting row get their row, and the rows
 * with no split get the split their client has now. Each failure is said with its reason.
 */
export async function catchUpCommissions(formData: FormData) {
  await requireFinance();
  const items = formData.getAll("item").map(String);
  const guiaIds = items.filter((item) => item.startsWith("guia:")).map((item) => item.slice(5));
  const shipmentIds = items.filter((item) => item.startsWith("split:")).map((item) => item.slice(6));
  const back = (message: string, kind: "notice" | "error" = "notice"): never => redirect(`/guias/accounting?${kind}=${encodeURIComponent(message)}`);
  if (guiaIds.length + shipmentIds.length === 0) back("Choose at least one AWB.", "error");
  let rows = 0;
  let linked = 0;
  let splits = 0;
  const left: string[] = [];
  for (const id of guiaIds) {
    const guia = await prisma.airWaybillDocument.findUnique({ where: { id }, select: { awb: true } });
    const name = guia?.awb || id;
    try {
      const result = await createAcctForGuia(id);
      if (result.created) rows += 1;
      else if (result.linked) linked += 1;
      else left.push(`${name} (it already has its row, or it is not issued)`);
    } catch (error) {
      console.error("catch up accounting row", name, error);
      left.push(`${name} (${error instanceof Error ? error.message.split("\n").pop() : "error"})`);
    }
  }
  for (const id of shipmentIds) {
    const shipment = await prisma.acctShipment.findUnique({ where: { id }, select: { awb: true } });
    const result = await applyClientSplits(id);
    if (result.ok) splits += 1;
    else left.push(`${shipment?.awb ?? id} (${result.error})`);
  }
  revalidatePath("/guias/accounting");
  revalidatePath("/guias/commissions");
  back(`${rows} rows made, ${linked} linked to the row of the Sheet and ${splits} splits applied.${left.length ? ` Left out: ${left.join("; ")}.` : ""}`);
}

/**
 * One click: gives every shipment with nobody to pay the split its client has now. Rows whose client still has only the house
 * are left alone, and so are the paid ones. The amounts are not touched.
 */
export async function recalcAllCommissions() {
  await requireFinance();
  const { noSplit } = await missingFromCommissions();
  let done = 0;
  const reasons = new Map<string, number>();
  for (const row of noSplit) {
    if (!row.clientReady) {
      reasons.set(`${row.client} has no split with people to pay yet (set it in Clients & team)`, (reasons.get(`${row.client} has no split with people to pay yet (set it in Clients & team)`) ?? 0) + 1);
      continue;
    }
    const result = await applyClientSplits(row.id);
    if (result.ok) done += 1;
    else reasons.set(result.error, (reasons.get(result.error) ?? 0) + 1);
  }
  revalidatePath("/guias/accounting");
  revalidatePath("/guias/commissions");
  const left = [...reasons].map(([reason, count]) => `${count} × ${reason}`);
  redirect(`/guias/accounting?notice=${encodeURIComponent(`Commissions recalculated for ${done} shipments.${left.length ? ` Left out: ${left.join("; ")}.` : ""}${noSplit.length >= 200 ? " There may be more: press it again." : ""}`)}`);
}

/**
 * Merges the AWBs that are in the accounting twice: the row of the Sheet stays, linked to the AWB, and the row made from the
 * AWB is removed. Each chosen item is "newRowId:sheetRowId".
 */
export async function mergeDuplicates(formData: FormData) {
  await requireFinance();
  const items = formData.getAll("pair").map(String);
  const back = (message: string, kind: "notice" | "error" = "notice"): never => redirect(`/guias/accounting?${kind}=${encodeURIComponent(message)}`);
  if (items.length === 0) back("Choose at least one AWB.", "error");
  let merged = 0;
  const left: string[] = [];
  for (const item of items) {
    const [freshId, oldId, flag] = item.split(":");
    const row = await prisma.acctShipment.findUnique({ where: { id: freshId ?? "" }, select: { awb: true } });
    const result = freshId && oldId ? await mergeDuplicate(freshId, oldId, flag === "invoiced") : ({ ok: false, error: "Bad choice." } as const);
    if (result.ok) merged += 1;
    else left.push(`${row?.awb ?? item} (${result.error})`);
  }
  revalidatePath("/guias/accounting");
  revalidatePath("/guias/commissions");
  back(`${merged} duplicates merged: the row of the Sheet stays and is linked to its AWB.${left.length ? ` Left out: ${left.join("; ")}.` : ""}`);
}

/** Removes the accounting rows of AWBs that are no longer issued, with their draft invoices. */
export async function removeOrphanShipments(formData: FormData) {
  const user = await requireFinance();
  if (!isAdmin(user)) redirect("/guias/accounting?error=Only%20an%20admin%20can%20remove%20a%20row");
  const ids = formData.getAll("orphan").map(String);
  const back = (message: string, kind: "notice" | "error" = "notice"): never => redirect(`/guias/accounting?${kind}=${encodeURIComponent(message)}`);
  if (ids.length === 0) back("Choose at least one row.", "error");
  let removed = 0;
  const left: string[] = [];
  for (const id of ids) {
    const row = await prisma.acctShipment.findUnique({ where: { id }, select: { awb: true } });
    const result = await removeOrphanShipment(id);
    if (result.ok) removed += 1;
    else left.push(`${row?.awb ?? id} (${result.error})`);
  }
  revalidatePath("/guias/accounting");
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/invoices");
  back(`${removed} rows removed with their draft invoices.${left.length ? ` Left out: ${left.join("; ")}.` : ""}`);
}

/** Marks the chosen commissions as paid to the person, on the chosen Paid on day (today when none is given), or back as unpaid. */
export async function markCommissions(formData: FormData) {
  await requireFinance();
  const ids = formData.getAll("splitId").map((value) => String(value));
  const paid = text(formData.get("mode")) !== "unpaid";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const date = paid ? parsePaidOn(text(formData.get("paidOn")), today) : null;
  const person = text(formData.get("person"));
  const returnTo = text(formData.get("returnTo"));
  const back = (message: string, kind: "notice" | "error" = "notice"): never => {
    const target = returnTo.startsWith("/guias/commissions") ? returnTo : `/guias/commissions${person ? `?person=${encodeURIComponent(person)}` : ""}`;
    const url = new URL(target, "http://commissions.local");
    url.searchParams.set(kind, message);
    redirect(`${url.pathname}?${url.searchParams.toString()}`);
  };
  if (ids.length === 0) back("Choose at least one commission.", "error");
  if (paid && !date) back("Paid on must be a date as YYYY-MM-DD.", "error");
  const result = await prisma.acctSplit.updateMany({ where: { id: { in: ids } }, data: { paid, paidDate: paid ? day(date as string) : null } });
  revalidatePath("/guias/commissions");
  revalidatePath("/guias/accounting");
  back(paid ? `${result.count} commissions marked as paid${person ? ` to ${person}` : ""}${date ? ` on ${date}` : ""}.` : `${result.count} commissions marked as unpaid.`);
}
