import Link from "next/link";
import { redirect } from "next/navigation";
import { AddCommission } from "@/components/add-commission";
import { CommissionsBoard, type CommissionBoardRow } from "@/components/commissions-board";
import { GuiaEyebrow } from "@/components/guia-eyebrow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canViewFinance, isAdmin } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isoDay, usd } from "@/lib/guias/acct-format";
import { commissionOf } from "@/lib/guias/acct-import";
import { commissionDateWhere, commissionMonths, resolveInvoiceNo } from "@/lib/guias/commission-list";
import { markCommissions, setClientPaid } from "@/server/acct-actions";
import type { Prisma } from "@prisma/client";

function one(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

const SELECT = "h-10 rounded-md border border-input bg-background px-3 text-sm";
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

export default async function CommissionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canViewFinance(user)) redirect("/guias?error=The%20accounting%20is%20only%20for%20the%20accounting");
  const params = await searchParams;
  const notice = one(params, "notice");
  const error = one(params, "error");
  const status = one(params, "status") ?? "unpaid";
  const clientPaidOnly = one(params, "clientPaid") === "1";
  const month = one(params, "month") ?? "";
  const from = one(params, "from") ?? "";
  const to = one(params, "to") ?? "";

  const people = await prisma.acctPerson.findMany({ where: { houseShare: false }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
  const houses = (await prisma.acctPerson.findMany({ where: { houseShare: true }, select: { name: true } })).map((person) => person.name);
  const clientNames = isAdmin(user) ? (await prisma.acctClient.findMany({ select: { name: true }, orderBy: { name: "asc" } })).map((client) => client.name) : [];
  const wanted = one(params, "person") ?? "";
  const person = people.find((item) => item.name === wanted) ?? people[0] ?? null;

  // What each person is owed and has been paid, over every month.
  const every = await prisma.acctSplit.findMany({ where: { payee: { notIn: houses } }, select: { payee: true, pct: true, paid: true, shipment: { select: { profit: true } } } });
  const totals = new Map<string, { owed: number; paid: number }>();
  for (const split of every) {
    const row = totals.get(split.payee) ?? { owed: 0, paid: 0 };
    const amount = commissionOf(split.shipment.profit, split.pct);
    if (split.paid) row.paid += amount;
    else row.owed += amount;
    totals.set(split.payee, row);
  }

  const monthRows = await prisma.acctShipment.findMany({
    where: { splits: { some: { payee: { notIn: houses } } } },
    select: { date: true },
  });
  const monthOptions = commissionMonths(monthRows.map((row) => row.date));
  const dateWhere = commissionDateWhere(month, from, to);
  const shipmentWhere: Prisma.AcctShipmentWhereInput = {
    ...(clientPaidOnly ? { clientPaid: true } : {}),
    ...(dateWhere ? { date: dateWhere } : {}),
  };

  const splits = person
    ? await prisma.acctSplit.findMany({
        where: {
          payee: person.name,
          ...(status === "unpaid" ? { paid: false } : status === "paid" ? { paid: true } : {}),
          ...(Object.keys(shipmentWhere).length ? { shipment: shipmentWhere } : {}),
        },
        orderBy: [{ shipment: { date: "desc" } }],
        include: { shipment: { include: { splits: { orderBy: { payee: "asc" } } } } },
      })
    : [];
  const shipmentIds = [...new Set(splits.map((split) => split.shipmentId))];
  const guiaIds = [...new Set(splits.map((split) => split.shipment.guiaId).filter((id): id is string => Boolean(id)))];
  const [invoices, guias] = await Promise.all([
    shipmentIds.length ? prisma.invoice.findMany({ where: { shipmentId: { in: shipmentIds } }, select: { shipmentId: true, number: true, status: true } }) : Promise.resolve([]),
    guiaIds.length ? prisma.airWaybillDocument.findMany({ where: { id: { in: guiaIds } }, select: { id: true, invoiceNumber: true, qboDocNumber: true } }) : Promise.resolve([]),
  ]);
  const invoiceOf = new Map(invoices.map((invoice) => [invoice.shipmentId, { number: invoice.number, status: invoice.status }]));
  const guiaOf = new Map(guias.map((guia) => [guia.id, guia]));
  const rows: CommissionBoardRow[] = splits.map((split) => {
    const invoice = invoiceOf.get(split.shipmentId) ?? null;
    const guia = split.shipment.guiaId ? guiaOf.get(split.shipment.guiaId) : undefined;
    const invoiceNo = resolveInvoiceNo(split.shipment.invoiceNo, invoice?.number, guia?.invoiceNumber, guia?.qboDocNumber);
    return {
      splitId: split.id,
      shipmentId: split.shipmentId,
      date: isoDay(split.shipment.date),
      awb: split.shipment.awb,
      client: split.shipment.client,
      airline: split.shipment.airline,
      invoiceNo,
      clientPaid: split.shipment.clientPaid,
      profit: split.shipment.profit,
      pct: split.pct,
      commission: commissionOf(split.shipment.profit, split.pct),
      paid: split.paid,
      paidOn: isoDay(split.paidDate),
      invoice,
      shipment: {
        id: split.shipment.id, awb: split.shipment.awb, kopeInCost: split.shipment.kopeInCost, invoicedOverride: split.shipment.invoicedOverride,
        invoiceNo: invoiceNo || split.shipment.invoiceNo, note: split.shipment.note, manualFields: split.shipment.manualFields,
        airCost: split.shipment.airCost, airSold: split.shipment.airSold, pickupCost: split.shipment.pickupCost, pickupSold: split.shipment.pickupSold,
        handlingCost: split.shipment.handlingCost, handlingSold: split.shipment.handlingSold, transferCost: split.shipment.transferCost, transferSold: split.shipment.transferSold,
        kopeHandling: split.shipment.kopeHandling, insuranceCost: split.shipment.insuranceCost, insuranceSold: split.shipment.insuranceSold, aes: split.shipment.aes, awbFee: split.shipment.awbFee, otherCost: split.shipment.otherCost, otherSold: split.shipment.otherSold,
      },
      splits: split.shipment.splits.map((item) => ({ id: item.id, payee: item.payee, pct: item.pct, paid: item.paid, house: houses.includes(item.payee) })),
    };
  });
  const filterParams = {
    person: person?.name ?? "",
    status,
    ...(clientPaidOnly ? { clientPaid: "1" } : {}),
    ...(month ? { month } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  const base = (over: Record<string, string>) => `/guias/commissions?${new URLSearchParams({ ...filterParams, ...over }).toString()}`;

  return (
    <div className="space-y-6">
      <div>
        <GuiaEyebrow />
        <h1 className="font-display text-4xl">Commissions</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">What each person is owed from the profit of the shipments, and what was already paid. The house share is not paid out.</p>
      </div>
      {notice ? <p className="rounded-md bg-secondary px-3 py-2 text-sm">{notice}</p> : null}
      {error ? <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">{error}</p> : null}

      <section className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {people.map((item) => {
          const row = totals.get(item.name) ?? { owed: 0, paid: 0 };
          return (
            <Link key={item.id} href={base({ person: item.name })} className={`rounded-lg border p-4 ${person?.name === item.name ? "border-primary bg-card" : "border-border bg-card hover:bg-secondary"}`}>
              <p className="font-medium">{item.name}</p>
              <p className="mt-1 text-sm">
                <span className="font-semibold">{usd(row.owed)}</span> <span className="text-muted-foreground">owed · {usd(row.paid)} paid</span>
              </p>
            </Link>
          );
        })}
      </section>

      {person ? (
        <>
          <form className="flex flex-wrap items-end gap-3 text-sm">
            <input type="hidden" name="person" value={person.name} />
            <label className="space-y-1 text-xs text-muted-foreground">
              Period / Month
              <select name="month" defaultValue={month} aria-label="Period / Month" className={`${SELECT} block`}>
                <option value="">All months</option>
                {monthOptions.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs text-muted-foreground">
              From
              <Input name="from" type="date" defaultValue={from} className="h-10 w-40" />
            </label>
            <label className="space-y-1 text-xs text-muted-foreground">
              To
              <Input name="to" type="date" defaultValue={to} className="h-10 w-40" />
            </label>
            <select name="status" defaultValue={status} aria-label="Status" className={SELECT}>
              <option value="unpaid">Unpaid</option>
              <option value="paid">Paid</option>
              <option value="all">All</option>
            </select>
            <label className="flex h-10 items-center gap-2">
              <input type="checkbox" name="clientPaid" value="1" defaultChecked={clientPaidOnly} />
              Only where the client has paid
            </label>
            <Button type="submit" variant="outline" size="sm">
              Filter
            </Button>
          </form>

          {isAdmin(user) ? <AddCommission people={people.map((item) => item.name)} clients={clientNames} defaultPerson={person.name} /> : null}

          <CommissionsBoard person={person.name} today={today()} rows={rows} returnTo={base({})} markCommissions={markCommissions} setClientPaid={setClientPaid} />
        </>
      ) : (
        <p className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">There is nobody on the team yet.</p>
      )}
    </div>
  );
}
