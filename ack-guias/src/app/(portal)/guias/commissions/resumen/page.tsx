import Link from "next/link";
import { redirect } from "next/navigation";
import { GuiaEyebrow } from "@/components/guia-eyebrow";
import { MigrationPending } from "@/components/migration-pending";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { usd } from "@/lib/guias/acct-format";
import { commissionSummaryFiltersFrom, commissionSummaryQuery, moneyOrPending } from "@/lib/guias/commission-summary";
import { loadCommissionSummary } from "@/lib/guias/commission-summary-data";
import { isPendingMigration, logMigrationError } from "@/lib/guias/migration-error";
import { markSummaryPaid, recordClientPayment, saveTripCosts, setAirlineClaim } from "@/server/commission-summary-actions";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

function one(params: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
}

export default async function CommissionSummaryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canViewFinance(user)) redirect("/guias?error=The%20accounting%20is%20only%20for%20the%20accounting");
  const params = one(await searchParams);
  const filters = commissionSummaryFiltersFrom(params, today());
  let summary;
  try {
    summary = await loadCommissionSummary(filters);
  } catch (caught) {
    if (!isPendingMigration(caught)) throw caught;
    logMigrationError("/guias/commissions/resumen", caught);
    return <MigrationPending />;
  }
  const download = (format: string) => `/api/guias/commission-summary?${commissionSummaryQuery(filters, { format })}`;
  const hidden = (
    <>
      <input type="hidden" name="mode" value={filters.mode} />
      <input type="hidden" name="from" value={filters.from} />
      <input type="hidden" name="to" value={filters.to} />
      <input type="hidden" name="invoiceFrom" value={filters.invoiceFrom} />
      <input type="hidden" name="invoiceTo" value={filters.invoiceTo} />
    </>
  );
  const cards = [
    ["Guías", String(summary.cards.awbs)],
    ["Total facturado", usd(summary.cards.invoiced)],
    ["Costo total", usd(summary.cards.costTotal)],
    ["Profit", usd(summary.cards.profit)],
    ["Comisión Victor", usd(summary.cards.victor)],
    ["Comisión Pamela", usd(summary.cards.pamela)],
    ["Parte de ACK", usd(summary.cards.ack)],
    ["Guías con costos pendientes", String(summary.cards.pendingCosts)],
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <GuiaEyebrow />
          <h1 className="font-display text-4xl">Resumen de Comisiones</h1>
          <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
            ACK TEAM LLC — Resumen de Comisiones ({summary.periodLabel}). Solo entran las guías con el cliente pagado y la comisión pendiente. Fuente: ACK Guías, {summary.armadoSource}, QuickBooks. Preparado por {user.name || user.email}.
          </p>
          <p className="mt-1 text-sm">
            <Link href="/guias/commissions" className="underline-offset-2 hover:underline">
              Volver a Commissions
            </Link>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={download("pdf")} className="rounded-md border border-border px-3 py-1.5 text-sm">
            Descargar PDF
          </a>
          <a href={download("excel")} className="rounded-md border border-border px-3 py-1.5 text-sm">
            Descargar Excel
          </a>
        </div>
      </div>

      {params.notice ? <p className="rounded-md bg-secondary px-3 py-2 text-sm">{params.notice}</p> : null}
      {params.error ? <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">{params.error}</p> : null}
      {summary.armadoError ? <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">No se pudo leer ACK Armado ({summary.armadoError}). El BUP queda como costo pendiente hasta que la hoja esté compartida con la cuenta de servicio.</p> : null}

      <form className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1 text-xs text-muted-foreground">
            Buscar por
            <select name="mode" defaultValue={filters.mode} className="block h-10 rounded-md border border-input bg-background px-3 text-sm">
              <option value="dates">Rango de fechas</option>
              <option value="invoices">Rango de facturas</option>
            </select>
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Desde
            <Input name="from" type="date" defaultValue={filters.from} className="h-10 w-40" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Hasta
            <Input name="to" type="date" defaultValue={filters.to} className="h-10 w-40" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Factura desde
            <Input name="invoiceFrom" defaultValue={filters.invoiceFrom} className="h-10 w-32" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Factura hasta
            <Input name="invoiceTo" defaultValue={filters.invoiceTo} className="h-10 w-32" />
          </label>
          <Button type="submit">Generar</Button>
        </div>
        <p className="text-xs text-muted-foreground">El rango de fechas usa el día en que el cliente pagó. Si ese día no quedó guardado, usa la fecha de la guía.</p>
      </form>

      <section className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border bg-card p-4">
            <p className="text-xs uppercase tracking-[0.12em] text-muted-foreground">{label}</p>
            <p className="mt-1 text-xl font-semibold">{value}</p>
          </div>
        ))}
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Resumen por factura / pago del cliente</h2>
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="border-b border-border text-xs uppercase tracking-[0.12em] text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Fecha</th>
                <th className="px-3 py-2">Cliente</th>
                <th className="px-3 py-2 text-right">Monto</th>
                <th className="px-3 py-2">Facturas</th>
                <th className="px-3 py-2">Referencia</th>
                <th className="px-3 py-2 text-right">Facturado</th>
                <th className="px-3 py-2 text-right">Costos</th>
                <th className="px-3 py-2 text-right">Profit</th>
                <th className="px-3 py-2 text-right">Victor</th>
                <th className="px-3 py-2 text-right">Pamela</th>
                <th className="px-3 py-2 text-right">ACK</th>
              </tr>
            </thead>
            <tbody>
              {summary.payments.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-3 py-6 text-muted-foreground">
                    No hay pagos en este rango.
                  </td>
                </tr>
              ) : (
                summary.payments.map((row) => (
                  <tr key={`${row.date}-${row.client}-${row.invoices}`} className="border-t border-border">
                    <td className="px-3 py-2">{row.date}</td>
                    <td className="px-3 py-2">{row.client}</td>
                    <td className="px-3 py-2 text-right">{usd(row.amount)}</td>
                    <td className="px-3 py-2">{row.invoices || "—"}</td>
                    <td className="px-3 py-2">{row.derived ? "Agrupado" : row.reference || "Pago registrado"}</td>
                    <td className="px-3 py-2 text-right">{usd(row.billed)}</td>
                    <td className="px-3 py-2 text-right">{usd(row.costs)}</td>
                    <td className="px-3 py-2 text-right">{usd(row.profit)}</td>
                    <td className="px-3 py-2 text-right">{usd(row.victor)}</td>
                    <td className="px-3 py-2 text-right">{usd(row.pamela)}</td>
                    <td className="px-3 py-2 text-right">{usd(row.ack)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <form action={recordClientPayment} className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-card p-3 text-sm">
          {hidden}
          <label className="space-y-1 text-xs text-muted-foreground">
            Fecha del pago
            <Input name="paidOn" type="date" defaultValue={today()} className="h-10 w-40" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Cliente
            <Input name="client" className="h-10 w-40" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Monto
            <Input name="amount" inputMode="decimal" className="h-10 w-28" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Facturas
            <Input name="invoices" placeholder="3001, 3002" className="h-10 w-40" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            Referencia
            <Input name="reference" className="h-10 w-32" />
          </label>
          <Button type="submit" variant="outline" size="sm">
            Registrar pago
          </Button>
        </form>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Resumen por vendedor</h2>
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border text-xs uppercase tracking-[0.12em] text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Vendedor</th>
                <th className="px-3 py-2 text-right">Guías</th>
                <th className="px-3 py-2 text-right">Profit acreditado</th>
                <th className="px-3 py-2 text-right">%</th>
                <th className="px-3 py-2 text-right">Comisión a pagar</th>
              </tr>
            </thead>
            <tbody>
              {summary.sellers.map((row) => (
                <tr key={row.name} className="border-t border-border">
                  <td className="px-3 py-2">{row.name}</td>
                  <td className="px-3 py-2 text-right">{row.awbs}</td>
                  <td className="px-3 py-2 text-right">{usd(row.profit)}</td>
                  <td className="px-3 py-2 text-right">{row.pctLabel}</td>
                  <td className="px-3 py-2 text-right font-medium">{usd(row.commission)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Detalle por guía</h2>
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full min-w-[1400px] text-left text-xs">
            <thead className="border-b border-border uppercase tracking-[0.08em] text-muted-foreground">
              <tr>
                {["Fecha", "AWB", "Cliente", "Factura QB", "CHW", "Facturado", "Aerolínea", "Pickup", "Transfer", "BUP/ULD", "Kope", "Seguro", "Otros", "Costo total", "Profit", "ACK", "Victor", "Pamela", "Andrés", "Justy"].map((label) => (
                  <th key={label} className="px-2 py-2 whitespace-nowrap">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {summary.rows.length === 0 ? (
                <tr>
                  <td colSpan={20} className="px-3 py-6 text-sm text-muted-foreground">
                    No hay guías con cliente pagado y comisión pendiente en este rango.
                  </td>
                </tr>
              ) : (
                summary.rows.map((row) => (
                  <tr key={row.shipmentId} className={`border-t border-border ${row.flags.length ? "bg-[#fff1e4]" : ""}`}>
                    <td className="whitespace-nowrap px-2 py-2">{row.date}</td>
                    <td className="whitespace-nowrap px-2 py-2 font-mono">{row.awb}</td>
                    <td className="px-2 py-2">{row.client}</td>
                    <td className="px-2 py-2">{row.invoiceNo}</td>
                    <td className="px-2 py-2 text-right">{row.chw}</td>
                    <td className="px-2 py-2 text-right">{usd(row.invoiced)}</td>
                    <td className="px-2 py-2 text-right">{moneyOrPending(row.airlineCost)}</td>
                    <td className="px-2 py-2 text-right">{moneyOrPending(row.pickupCost)}</td>
                    <td className="px-2 py-2 text-right">{moneyOrPending(row.transferCost)}</td>
                    <td className="px-2 py-2 text-right">{moneyOrPending(row.bupCost)}</td>
                    <td className="px-2 py-2 text-right">{usd(row.kope)}</td>
                    <td className="px-2 py-2 text-right">{usd(row.insurance)}</td>
                    <td className="px-2 py-2 text-right">{usd(row.other)}</td>
                    <td className="px-2 py-2 text-right">{row.pendingCost ? "Pendiente" : usd(row.costTotal)}</td>
                    <td className="px-2 py-2 text-right">{row.profit == null ? "Pendiente" : usd(row.profit)}</td>
                    <td className="px-2 py-2 text-right">{row.ack == null ? "Pendiente" : usd(row.ack)}</td>
                    <td className="px-2 py-2 text-right">{row.victor == null ? "Pendiente" : usd(row.victor)}</td>
                    <td className="px-2 py-2 text-right">{row.pamela == null ? "Pendiente" : usd(row.pamela)}</td>
                    <td className="px-2 py-2 text-right">{row.andres == null ? "Pendiente" : usd(row.andres)}</td>
                    <td className="px-2 py-2 text-right">{row.justy == null ? "Pendiente" : usd(row.justy)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Guías a revisar</h2>
        {summary.flagged.length === 0 ? (
          <p className="text-sm text-muted-foreground">Ninguna guía de este resumen tiene costo faltante, profit negativo, reclamo abierto o diferencia con QuickBooks.</p>
        ) : (
          <ul className="space-y-2">
            {summary.flagged.map((row) => (
              <li key={row.shipmentId} className="rounded-lg border border-border bg-[#fff1e4] p-3 text-sm">
                <p className="font-medium">
                  {row.awb} · {row.client} · {row.pendingCost ? `Pendiente: faltan ${row.missingCosts.join(", ")}` : row.flags.join(", ")}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <form action={setAirlineClaim} className="flex flex-wrap items-end gap-2">
                    {hidden}
                    <input type="hidden" name="shipmentId" value={row.shipmentId} />
                    <input type="hidden" name="open" value={row.flags.includes("reclamo abierto") ? "0" : "1"} />
                    <Button type="submit" variant="outline" size="sm">
                      {row.flags.includes("reclamo abierto") ? "Cerrar reclamo" : "Marcar reclamo"}
                    </Button>
                  </form>
                  {row.pendingCost ? (
                    <form action={saveTripCosts} className="flex flex-wrap items-end gap-2">
                      {hidden}
                      <input type="hidden" name="shipmentId" value={row.shipmentId} />
                      <Input name="airlineInvoiceTotal" placeholder="Aerolínea" className="h-8 w-28" />
                      <Input name="tripPickupCost" placeholder="Pickup real" className="h-8 w-28" />
                      <Input name="tripTransferCost" placeholder="Transfer real" className="h-8 w-28" />
                      <Input name="bupCostManual" placeholder="BUP" className="h-8 w-24" />
                      <Button type="submit" variant="outline" size="sm">
                        Guardar costos del viaje
                      </Button>
                    </form>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <form action={markSummaryPaid} className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-card p-4">
        {hidden}
        <label className="space-y-1 text-xs text-muted-foreground">
          Fecha de pago
          <Input name="paidOn" type="date" defaultValue={today()} className="h-10 w-40" />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          Cheque o transferencia
          <select name="method" className="block h-10 rounded-md border border-input bg-background px-3 text-sm">
            <option value="check">Cheque</option>
            <option value="transfer">Transferencia</option>
          </select>
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          Número
          <Input name="reference" className="h-10 w-40" required />
        </label>
        <Button type="submit">Marcar como pagadas</Button>
      </form>
    </div>
  );
}
