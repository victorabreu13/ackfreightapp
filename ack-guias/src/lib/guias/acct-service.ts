import { codeForPlace } from "@/lib/awb/airports";
import { prisma } from "@/lib/db";
import { ruleCost, ruleOf, tableFor, type CostRule } from "@/lib/guias/acct-costs";
import { airlineOfAwb, linesFor, matchProvider, NO_RULES, totalsOf, tripShares, uldsFromBup, uldText, type ClientRules, type Lines } from "@/lib/guias/acct-engine";
import { AMOUNT_KEYS, isManual, soldFromInvoiceLines } from "@/lib/guias/commission-edit";
import { awbDigits, pairDuplicates } from "@/lib/guias/acct-duplicates";
import { pickupTruckerOf } from "@/lib/guias/files";
import { ensureAcctClientByName, ensureAcctClientFor } from "@/lib/guias/acct-link";
import { AES_FEE, DEFAULT_AWB_FEE, UN_FEE, aesAmount, awbFeeAmount, unFeeAmount } from "@/lib/guias/billing-rules";
import { normalizeBillToName } from "@/lib/guias/bill-to-name";

/** The accounting row of an AWB: made when the AWB is issued, from its numbers, its client and its truckers. */

/** Today in New York, as YYYY-MM-DD. */
function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

/** The airport code of a destination: the three letters in parentheses, the code itself, or the code of the place. */
export function destinationCode(value: string | null | undefined): string {
  const text = (value ?? "").trim().toUpperCase();
  const inParentheses = text.match(/\(([A-Z]{3})\)/)?.[1];
  if (inParentheses) return inParentheses;
  if (/^[A-Z]{3}$/.test(text)) return text;
  const known = codeForPlace(value);
  return /^[A-Z]{3}$/.test(known) ? known : text;
}

type ShipmentLines = {
  airCost: number; airSold: number; pickupCost: number; pickupSold: number; handlingCost: number; handlingSold: number;
  transferCost: number; transferSold: number; kopeHandling: number; kopeInCost: boolean; insuranceCost: number; insuranceSold: number;
  aes: number; awbFee: number; otherCost: number; otherSold: number; invoicedOverride: number | null;
};

/** The totals of a shipment from the lines it holds. */
export function totalsFromShipment(shipment: ShipmentLines) {
  const lines: Lines = {
    airCost: shipment.airCost, airSold: shipment.airSold, pickupCost: shipment.pickupCost, pickupSold: shipment.pickupSold,
    handlingCost: shipment.handlingCost, handlingSold: shipment.handlingSold, transferCost: shipment.transferCost, transferSold: shipment.transferSold,
    kopeHandling: shipment.kopeHandling, insuranceCost: shipment.insuranceCost, insuranceSold: shipment.insuranceSold, aes: shipment.aes, awbFee: shipment.awbFee,
    otherCost: shipment.otherCost, otherSold: shipment.otherSold,
  };
  return totalsOf(lines, shipment.kopeInCost, shipment.invoicedOverride);
}

/**
 * Makes the shipment follow its invoice: each line of the invoice goes to the rubro it belongs to (PICKUP to the pickup,
 * AIRFREIGHT to the air freight, and so on), and a charge with no rubro of its own (a DGD, an inspection) goes to the other
 * charges. So the amounts, the profit and the commissions are those of what the client is billed. Called each time the draft of
 * the invoice is saved.
 */
export async function syncShipmentWithInvoice(shipmentId: string, invoiceLines: Array<{ product: string; amount: number }>): Promise<void> {
  const shipment = await prisma.acctShipment.findUnique({ where: { id: shipmentId } });
  if (!shipment) return;
  const sold = soldFromInvoiceLines(invoiceLines);
  const changed = { ...shipment, ...sold, invoicedOverride: null };
  const totals = totalsFromShipment(changed);
  const same = (Object.keys(sold) as Array<keyof typeof sold>).every((key) => shipment[key] === sold[key]);
  if (same && shipment.invoicedOverride === null && totals.invoiced === shipment.invoiced && totals.profit === shipment.profit) return;
  await prisma.acctShipment.update({ where: { id: shipmentId }, data: { ...sold, invoicedOverride: null, ...totals } });
}

/**
 * The accounting client of an AWB: the one linked to its client, or the one whose name matches. When there is none it is
 * made now, marked as not configured, so the AWB is never left without a client in Clients & team.
 */
async function clientFor(name: string, guiaClientId: string | null) {
  const withSplits = { splits: true } as const;
  if (guiaClientId) {
    const linked = await prisma.acctClient.findUnique({ where: { guiaClientId }, include: withSplits });
    if (linked) return linked;
  }
  const wanted = normalizeBillToName(name);
  if (!wanted) return null;
  const clients = await prisma.acctClient.findMany({ include: withSplits });
  const found =
    clients.find((client) => normalizeBillToName(client.name) === wanted) ??
    clients.find((client) => {
      const key = normalizeBillToName(client.name);
      return key.length >= 3 && (wanted.startsWith(`${key} `) || wanted === key);
    }) ??
    null;
  if (found) return found;
  const made = guiaClientId ? await ensureAcctClientFor({ id: guiaClientId, name }) : await ensureAcctClientByName(name);
  return made ? prisma.acctClient.findUnique({ where: { id: made.id }, include: withSplits }) : null;
}

/**
 * Charges the cost of a trip price to the biggest shipment of the day, and none to the rest. A provider that charges by
 * pallets has nothing to share, since each shipment carries its own price.
 */
export async function settleTrips(date: Date, provider: string, kind: "pickup" | "transfer") {
  const found = await prisma.acctProvider.findUnique({ where: { name: provider } });
  if (!found) return;
  const rule = ruleOf(found, kind);
  if (rule.mode !== "per_trip" || rule.tripCost == null) return;
  const column = kind === "pickup" ? "pickupProvider" : "transferProvider";
  const shipments = await prisma.acctShipment.findMany({ where: { date, [column]: provider }, orderBy: { createdAt: "asc" } });
  if (shipments.length === 0) return;
  const shares = tripShares(shipments.map((shipment) => ({ id: shipment.id, chw: shipment.chw })), rule.tripCost);
  for (const shipment of shipments) {
    // A cost corrected by hand stays as it was typed.
    if (isManual(shipment.manualFields, kind === "pickup" ? "pickupCost" : "transferCost")) continue;
    const cost = shares.get(shipment.id) ?? 0;
    const changed = { ...shipment, ...(kind === "pickup" ? { pickupCost: cost } : { transferCost: cost }) };
    const totals = totalsFromShipment(changed);
    await prisma.acctShipment.update({ where: { id: shipment.id }, data: { ...(kind === "pickup" ? { pickupCost: cost } : { transferCost: cost }), ...totals } });
  }
}

/**
 * Works out the accounting numbers of an issued AWB: the client rules, the rate table of the date, the ULDs of its BUP and
 * the providers of its pickup order and its delivery order give its costs and its sell. What could not be worked out is in
 * the notes, to be filled in by hand. Null when the AWB is not issued.
 */
async function buildAcct(guiaId: string, date: Date) {
  const guia = await prisma.airWaybillDocument.findFirst({ where: { id: guiaId, product: "guia", status: "issued" }, include: { lines: { orderBy: { sortOrder: "asc" } }, guiaClient: { select: { name: true } } } });
  if (!guia) return null;
  const notes: string[] = [];
  const clientLabel = guia.guiaClient?.name || guia.clientLabel || "";
  const client = await clientFor(clientLabel, guia.guiaClientId);
  if (client?.needsSetup) notes.push(`The client ${client.name} was made automatically and is not configured yet: set how it is charged, its split and its invoice data in Clients & team.`);
  if (!client) notes.push(`No accounting client matches "${clientLabel}": its rules and its split were left empty.`);
  const rules: ClientRules = client ?? NO_RULES;

  const awb = guia.awb.trim();
  const airline = airlineOfAwb(awb) ?? (guia.carrierName ?? "").toUpperCase();
  const dest = destinationCode(guia.destination);
  const line = guia.lines[0];
  const pcs = line?.pieces ?? 0;
  const gross = line?.grossWeight ?? 0;
  const chw = line?.chargeableWeight ?? gross;

  const starts = (await prisma.airlineRate.findMany({ distinct: ["effectiveFrom"], select: { effectiveFrom: true } })).map((row) => row.effectiveFrom);
  const table = tableFor(starts, date);
  const lane = table ? await prisma.airlineRate.findFirst({ where: { airline, destination: dest, effectiveFrom: table } }) : null;
  if (!lane) notes.push(`No rate for ${airline} to ${dest} in the table of the day: the air freight was left at 0.`);
  else if (lane.buyRate == null || lane.sellRate == null) notes.push(`The rate of ${airline} to ${dest} is missing its ${lane.buyRate == null ? "cost" : "sell"}.`);

  const ulds = guia.bup ? uldsFromBup(guia.bupItems) : [];
  const uldHandling = Object.fromEntries((await prisma.acctUldCost.findMany()).map((row) => [row.uld, row.handlingCost]));
  for (const uld of ulds) if (!(uld.type in uldHandling)) notes.push(`The ULD ${uld.type} has no handling cost in Costs.`);

  // The pickup trucker is read from the pickup order and the trucker from the delivery order. Each is a provider by its name.
  const providers = await prisma.acctProvider.findMany();
  const pickupTrucker = pickupTruckerOf(guia);
  const transferTrucker = (guia.truckerName ?? "").trim();
  const pickupProvider = matchProvider(pickupTrucker, providers);
  const transferProvider = matchProvider(transferTrucker, providers);
  if (pickupTrucker && !pickupProvider) notes.push(`The pickup trucker "${pickupTrucker}" is not a provider in Costs: the pickup cost is typed.`);
  if (transferTrucker && !transferProvider) notes.push(`The trucker "${transferTrucker}" is not a provider in Costs: the transfer cost is typed.`);

  // A base-and-steps provider charges by the pallets of the pickup order, which are its pieces. A trip price is shared out afterwards.
  const ruleFor = (name: string | null, kind: "pickup" | "transfer"): CostRule | null => {
    const found = providers.find((provider) => provider.name === name);
    return found ? ruleOf(found, kind) : null;
  };
  const pickupRule = ruleFor(pickupProvider, "pickup");
  const transferRule = ruleFor(transferProvider, "transfer");
  const tiered = (rule: CostRule | null, units: number) => (rule?.mode === "tiered" ? (ruleCost(rule, units) ?? 0) : 0);
  if (pickupRule?.mode === "manual") notes.push(`The pickup by ${pickupProvider} is typed.`);
  if (transferRule?.mode === "manual") notes.push(`The transfer by ${transferProvider} is typed.`);

  const settings = Object.fromEntries((await prisma.acctSetting.findMany()).map((row) => [row.key, row.value]));
  const dg = Boolean(guia.dgDeclarable);
  const dgRate = dg && guia.dgSpotRate && guia.dgSpotRate > 0 ? guia.dgSpotRate : null;
  if (dg && !dgRate) notes.push("This AWB is dangerous goods and has no confirmed DG or SPOT rate: the contract rate was not applied.");
  const origin = destinationCode(guia.departure) || "MIA";
  const route = client && prisma.clientRouteRate
    ? await prisma.clientRouteRate.findUnique({ where: { clientId_origin_dest: { clientId: client.id, origin, dest } } })
    : null;
  const agreed = guia.guiaClientId
    ? await prisma.clientAgreedRate.findUnique({ where: { agentKey_guiaClientId: { agentKey: guia.agentKey, guiaClientId: guia.guiaClientId } } }).catch(() => null)
    : null;
  const sellRate = dg ? dgRate : (route?.ratePerKg ?? rules.flatSellPerKg ?? agreed?.ratePerKg ?? lane?.sellRate ?? null);
  const billedRules = dg
    ? { ...rules, flatSellPerKg: dgRate, awbFee: awbFeeAmount(rules.awbFee, settings.defaultAwbFee ?? DEFAULT_AWB_FEE) }
    : { ...rules, flatSellPerKg: route?.ratePerKg ?? rules.flatSellPerKg ?? agreed?.ratePerKg ?? null, awbFee: awbFeeAmount(rules.awbFee, settings.defaultAwbFee ?? DEFAULT_AWB_FEE) };
  const lines = linesFor({
    rules: billedRules, gross, chw, cargoValue: 0,
    lane: dg ? { cost: lane?.buyRate ?? null, sell: dgRate } : { cost: lane?.buyRate ?? null, sell: sellRate },
    ulds, uldHandling,
    minimums: { pickup: settings.minPickupSold ?? 75, handling: settings.minHandlingSold ?? 75, transfer: settings.minTransferSold ?? 75 },
    pickupCost: tiered(pickupRule, pcs), transferCost: tiered(transferRule, pcs), aes: aesAmount(guia.aesItn, settings.aesFee ?? AES_FEE),
  });
  const declarationFee = unFeeAmount(dg, guia.unFee, settings.unFee ?? UN_FEE);
  if (declarationFee > 0) {
    lines.otherSold = declarationFee;
    lines.otherCost = 0;
  }
  if (billedRules.awbFee <= 0) notes.push("The AWB fee is $0. Set it on the client or in Costs so every invoice carries the AWB charge.");
  return {
    client, rules: billedRules, lines, notes, pickupProvider, transferProvider,
    fields: {
      client: client?.name ?? (clientLabel.toUpperCase() || "NO CLIENT"), awb, airline, dest, uldText: uldText(ulds), pcs, gross, chw,
      costRate: lane?.buyRate ?? null, sellRate,
    },
  };
}

/** Makes the accounting row of an issued AWB, once. */
export async function createAcctForGuia(guiaId: string): Promise<{ created: boolean; linked?: boolean; notes: string[] }> {
  const existing = await prisma.acctShipment.findUnique({ where: { guiaId }, select: { id: true } });
  if (existing) return { created: false, notes: [] };
  const date = day(today());
  const built = await buildAcct(guiaId, date);
  if (!built) return { created: false, notes: [] };
  // An AWB that was loaded from the Sheet already has its row, which is not linked to the AWB: it is linked, not made again,
  // or its commission would count twice.
  const key = awbDigits(built.fields.awb);
  if (key.length === 11) {
    const sheetRows = await prisma.acctShipment.findMany({ where: { guiaId: null }, select: { id: true, awb: true } });
    const sheet = sheetRows.filter((row) => awbDigits(row.awb) === key);
    if (sheet.length === 1) {
      await prisma.acctShipment.update({ where: { id: sheet[0].id }, data: { guiaId } });
      return { created: false, linked: true, notes: [] };
    }
  }
  const { client, rules, lines, notes, pickupProvider, transferProvider } = built;
  const totals = totalsOf(lines, rules.kopeInCost);
  const created = await prisma.acctShipment.create({
    data: {
      guiaId, date, ...built.fields, pickupProvider, transferProvider, kopeInCost: rules.kopeInCost,
      ...lines, ...totals,
      note: notes.length ? notes.join(" ") : null, source: "guia",
    },
  });
  if (client?.splits.length) {
    await prisma.acctSplit.createMany({ data: client.splits.map((split) => ({ shipmentId: created.id, payee: split.payee, pct: split.pct })) });
  }
  if (pickupProvider) await settleTrips(date, pickupProvider, "pickup");
  if (transferProvider) await settleTrips(date, transferProvider, "transfer");
  return { created: true, notes };
}

/**
 * What is not reaching the commissions: issued AWBs of ACK with no accounting row (the row failed to be made, or the AWB was
 * issued before the accounting existed), and accounting rows of an AWB with no split, which have no commission to pay.
 */
export async function missingFromCommissions() {
  const rows = await prisma.acctShipment.findMany({ where: { guiaId: { not: null } }, select: { guiaId: true } });
  const have = rows.map((row) => row.guiaId as string);
  const noRow = await prisma.airWaybillDocument.findMany({
    where: { product: "guia", agentKey: "ack", status: "issued", id: { notIn: have } },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: { id: true, awb: true, clientLabel: true, createdAt: true, guiaClient: { select: { name: true } } },
  });
  const sheetKeys = new Set((await prisma.acctShipment.findMany({ where: { guiaId: null }, select: { awb: true } })).map((row) => awbDigits(row.awb)));
  // A client made automatically has only the house as its split, so its AWBs have nobody to pay: they count as having no split.
  const houses = (await prisma.acctPerson.findMany({ where: { houseShare: true }, select: { name: true } })).map((person) => person.name);
  const candidates = await prisma.acctShipment.findMany({
    where: { guiaId: { not: null }, splits: { every: { payee: { in: houses }, paid: false } } },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: 600,
    select: { id: true, date: true, awb: true, client: true, splits: { select: { id: true } } },
  });
  const configured = await prisma.acctClient.findMany({
    where: { name: { in: [...new Set(candidates.map((row) => row.client))] }, splits: { some: { payee: { notIn: houses } } } },
    select: { name: true },
  });
  const ready = new Set(configured.map((client) => client.name));
  // A row with a split of the house only is listed once its client has people to pay; a row with no split is always listed.
  const noSplit = candidates.filter((row) => row.splits.length === 0 || ready.has(row.client)).slice(0, 200);
  return {
    noRow: noRow.map((guia) => ({ id: guia.id, awb: guia.awb || "Draft", client: guia.guiaClient?.name || guia.clientLabel || "—", createdAt: guia.createdAt, inSheet: sheetKeys.has(awbDigits(guia.awb)) })),
    noSplit: noSplit.map((row) => ({ id: row.id, date: row.date, awb: row.awb, client: row.client, clientReady: ready.has(row.client) })),
  };
}

/**
 * The AWBs that are in the accounting twice: the row of the Sheet (not linked to the AWB) and a row made from the AWB of the
 * system. The row of the Sheet keeps the payments, so it is the one that stays.
 */
export async function findDuplicateShipments() {
  const fresh = await prisma.acctShipment.findMany({
    where: { guiaId: { not: null } },
    select: { id: true, guiaId: true, awb: true, date: true, client: true, profit: true, splits: { select: { paid: true } } },
  });
  const invoices = await prisma.invoice.findMany({ where: { shipmentId: { in: fresh.map((row) => row.id) } }, select: { shipmentId: true, number: true, status: true, sentAt: true } });
  const invoiceOf = new Map(invoices.map((invoice) => [invoice.shipmentId as string, invoice]));
  const old = await prisma.acctShipment.findMany({ where: { guiaId: null }, select: { id: true, awb: true, date: true, client: true, profit: true, invoiceNo: true } });
  const blocked = (row: (typeof fresh)[number]) => {
    const invoice = invoiceOf.get(row.id);
    if (invoice && (invoice.status !== "draft" || invoice.sentAt)) return `Its invoice #${invoice.number} was already sent.`;
    return row.splits.some((split) => split.paid) ? "A commission was already paid on it." : null;
  };
  const pairs = pairDuplicates(fresh.map((row) => ({ id: row.id, awb: row.awb, blocked: blocked(row) })), old);
  const freshById = new Map(fresh.map((row) => [row.id, row]));
  const oldById = new Map(old.map((row) => [row.id, row]));
  return pairs
    .map((pair) => {
      const oldRow = pair.oldId ? (oldById.get(pair.oldId) ?? null) : null;
      const draft = invoiceOf.get(pair.freshId);
      // A draft is removed with its row only when the row of the Sheet was already invoiced. If it was not, the draft may be the real invoice.
      const unsure = Boolean(draft && !pair.blocked && oldRow && !oldRow.invoiceNo);
      return {
        freshId: pair.freshId,
        oldId: pair.oldId,
        awb: pair.awb,
        blocked: pair.blocked,
        draftInvoice: draft && !pair.blocked ? draft.number : null,
        /** The row of the Sheet has no invoice number: it is merged only when somebody says it was already invoiced. */
        needsConfirm: unsure,
        fresh: freshById.get(pair.freshId)!,
        old: oldRow,
      };
    })
    .sort((a, b) => b.fresh.date.getTime() - a.fresh.date.getTime());
}

/**
 * Keeps the row of the Sheet, links it to the AWB, and removes the row made from the AWB with its draft invoice. Refused when
 * the invoice was sent or a commission was already paid, since that is not a copy any more, and when the row of the Sheet was
 * never invoiced, since the draft may then be the real invoice.
 */
export async function mergeDuplicate(freshId: string, oldId: string, confirmedInvoiced = false): Promise<{ ok: true } | { ok: false; error: string }> {
  const fresh = await prisma.acctShipment.findUnique({ where: { id: freshId }, include: { splits: true } });
  const old = await prisma.acctShipment.findUnique({ where: { id: oldId } });
  if (!fresh?.guiaId) return { ok: false, error: "The new row was not found." };
  if (!old || old.guiaId) return { ok: false, error: "The row of the Sheet was not found, or it is already linked." };
  if (awbDigits(fresh.awb) !== awbDigits(old.awb)) return { ok: false, error: "The two rows are not the same AWB." };
  if (fresh.splits.some((split) => split.paid)) return { ok: false, error: "A commission was already paid on the new row." };
  const invoice = await prisma.invoice.findUnique({ where: { shipmentId: freshId }, select: { id: true, number: true, status: true, sentAt: true } });
  if (invoice && (invoice.status !== "draft" || invoice.sentAt)) return { ok: false, error: `Its invoice #${invoice.number} was already sent.` };
  if (invoice && !old.invoiceNo && !confirmedInvoiced) return { ok: false, error: `The draft invoice #${invoice.number} may be the real one: the row of the Sheet has no invoice number.` };
  await prisma.$transaction([
    ...(invoice ? [prisma.invoice.delete({ where: { id: invoice.id } })] : []),
    prisma.acctShipment.delete({ where: { id: freshId } }),
    prisma.acctShipment.update({ where: { id: oldId }, data: { guiaId: fresh.guiaId } }),
  ]);
  // The cost of a trip was shared among the shipments of the day, and one of them is gone.
  if (fresh.pickupProvider) await settleTrips(fresh.date, fresh.pickupProvider, "pickup");
  if (fresh.transferProvider) await settleTrips(fresh.date, fresh.transferProvider, "transfer");
  return { ok: true };
}

/**
 * The check of the issued AWBs against the commissions: each issued AWB of ACK must have its accounting row, and its row a split
 * with somebody to pay. What is not so is listed. AWBs twice in the accounting are listed too.
 */
export async function auditCommissions() {
  const houses = (await prisma.acctPerson.findMany({ where: { houseShare: true }, select: { name: true } })).map((person) => person.name);
  const guias = await prisma.airWaybillDocument.findMany({
    where: { product: "guia", agentKey: "ack", status: "issued" },
    select: { id: true, awb: true, clientLabel: true, guiaClient: { select: { name: true } } },
  });
  const rows = await prisma.acctShipment.findMany({ select: { id: true, guiaId: true, awb: true, client: true, profit: true, splits: { select: { payee: true } } } });
  const byGuia = new Map(rows.filter((row) => row.guiaId).map((row) => [row.guiaId as string, row]));
  const issuedIds = new Set(guias.map((guia) => guia.id));
  const item = (guia: (typeof guias)[number]) => ({ id: guia.id, awb: guia.awb || "Draft", client: guia.guiaClient?.name || guia.clientLabel || "—" });
  const noRow: ReturnType<typeof item>[] = [];
  const noPerson: Array<ReturnType<typeof item> & { split: string }> = [];
  const noProfit: Array<ReturnType<typeof item> & { profit: number }> = [];
  for (const guia of guias) {
    const row = byGuia.get(guia.id);
    if (!row) noRow.push(item(guia));
    else if (!row.splits.some((split) => !houses.includes(split.payee))) noPerson.push({ ...item(guia), split: row.splits.map((split) => split.payee).join(", ") || "none" });
    else if (row.profit <= 0) noProfit.push({ ...item(guia), profit: row.profit });
  }
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const key = awbDigits(row.awb);
    if (key.length === 11) groups.set(key, [...(groups.get(key) ?? []), row.awb]);
  }
  const twice = [...groups.values()].filter((list) => list.length > 1).map((list) => ({ awb: list[0], times: list.length }));
  const orphans = rows.filter((row) => row.guiaId && !issuedIds.has(row.guiaId)).map((row) => ({ id: row.id, awb: row.awb, client: row.client }));
  return { issued: guias.length, withCommission: guias.length - noRow.length - noPerson.length, noRow, noPerson, noProfit, twice, orphans };
}

/**
 * Removes the accounting row of an AWB that is no longer issued (it was deleted or un-issued), with its draft invoice. Refused
 * when the AWB is issued, a commission was already paid, or the invoice was sent.
 */
export async function removeOrphanShipment(shipmentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const shipment = await prisma.acctShipment.findUnique({ where: { id: shipmentId }, include: { splits: true } });
  if (!shipment?.guiaId) return { ok: false, error: "This row is not from an AWB of the system." };
  const issued = await prisma.airWaybillDocument.findFirst({ where: { id: shipment.guiaId, product: "guia", status: "issued" }, select: { id: true } });
  if (issued) return { ok: false, error: "The AWB is issued, so its row stays." };
  if (shipment.splits.some((split) => split.paid)) return { ok: false, error: "A commission was already paid on it." };
  const invoice = await prisma.invoice.findUnique({ where: { shipmentId }, select: { id: true, number: true, status: true, sentAt: true } });
  if (invoice && (invoice.status !== "draft" || invoice.sentAt)) return { ok: false, error: `Its invoice #${invoice.number} was already sent.` };
  await prisma.$transaction([
    ...(invoice ? [prisma.invoice.delete({ where: { id: invoice.id } })] : []),
    prisma.acctShipment.delete({ where: { id: shipmentId } }),
  ]);
  if (shipment.pickupProvider) await settleTrips(shipment.date, shipment.pickupProvider, "pickup");
  if (shipment.transferProvider) await settleTrips(shipment.date, shipment.transferProvider, "transfer");
  return { ok: true };
}

/** Gives a shipment with no split the split its client has now. The amounts are not touched, so an invoiced shipment is fine. */
export async function applyClientSplits(shipmentId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const shipment = await prisma.acctShipment.findUnique({ where: { id: shipmentId }, include: { splits: true } });
  if (!shipment?.guiaId) return { ok: false, error: "This shipment did not come from an AWB of the system." };
  const houses = (await prisma.acctPerson.findMany({ where: { houseShare: true }, select: { name: true } })).map((person) => person.name);
  // Only a row with nobody to pay is given the split: the one of the house only, which a new client has, counts as none.
  if (shipment.splits.some((split) => split.paid || !houses.includes(split.payee))) return { ok: false, error: "It already has a split with people to pay." };
  const guia = await prisma.airWaybillDocument.findUnique({ where: { id: shipment.guiaId }, select: { clientLabel: true, guiaClientId: true, guiaClient: { select: { name: true } } } });
  const label = guia?.guiaClient?.name || guia?.clientLabel || shipment.client;
  const client = await clientFor(label, guia?.guiaClientId ?? null);
  if (!client || !client.splits.some((split) => !houses.includes(split.payee))) return { ok: false, error: `${client?.name ?? label} has no split with people to pay yet: set it in Clients & team.` };
  await prisma.$transaction([
    prisma.acctSplit.deleteMany({ where: { shipmentId } }),
    prisma.acctSplit.createMany({ data: client.splits.map((split) => ({ shipmentId, payee: split.payee, pct: split.pct })) }),
  ]);
  return { ok: true };
}

/**
 * Works a shipment out again with the rules the client has now: for an AWB that was issued before its client was
 * configured. The amounts typed by hand are kept, and so are the splits once somebody was paid. A shipment that already has
 * an invoice is left alone, because the invoice was made from its numbers.
 */
export async function recalcShipment(shipmentId: string): Promise<{ ok: true; notes: string[] } | { ok: false; error: string }> {
  const shipment = await prisma.acctShipment.findUnique({ where: { id: shipmentId }, include: { splits: true } });
  if (!shipment) return { ok: false, error: "That shipment was not found." };
  if (!shipment.guiaId) return { ok: false, error: "This shipment did not come from an AWB of the system, so it cannot be worked out again." };
  const invoice = await prisma.invoice.findUnique({ where: { shipmentId }, select: { number: true } });
  if (invoice) return { ok: false, error: `Invoice #${invoice.number} was already made from this shipment. Correct its amounts by hand instead.` };
  const built = await buildAcct(shipment.guiaId, shipment.date);
  if (!built) return { ok: false, error: "The AWB of this shipment is not issued." };
  const lines = { ...built.lines };
  for (const key of AMOUNT_KEYS) if (isManual(shipment.manualFields, key)) lines[key] = shipment[key];
  const kopeInCost = isManual(shipment.manualFields, "kopeInCost") ? shipment.kopeInCost : built.rules.kopeInCost;
  const totals = totalsOf(lines, kopeInCost, shipment.invoicedOverride);
  const clientSplits = built.client?.splits ?? [];
  const anyPaid = shipment.splits.some((split) => split.paid);
  await prisma.$transaction([
    prisma.acctShipment.update({
      where: { id: shipmentId },
      data: { ...built.fields, pickupProvider: built.pickupProvider, transferProvider: built.transferProvider, kopeInCost, ...lines, ...totals, note: built.notes.length ? built.notes.join(" ") : null },
    }),
    ...(!anyPaid && clientSplits.length
      ? [
          prisma.acctSplit.deleteMany({ where: { shipmentId } }),
          prisma.acctSplit.createMany({ data: clientSplits.map((split) => ({ shipmentId, payee: split.payee, pct: split.pct })) }),
        ]
      : []),
  ]);
  if (built.pickupProvider) await settleTrips(shipment.date, built.pickupProvider, "pickup");
  if (built.transferProvider) await settleTrips(shipment.date, built.transferProvider, "transfer");
  return { ok: true, notes: built.notes };
}
