import { GuiaClientRateForm, type GuiaClientOption } from "@/components/guia-client-rate-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { companyTitle } from "@/lib/guias/qbo";
import { createQboInvoice, markGuiaInvoiced, saveQboWeight } from "@/server/guia-billing-actions";
import { pullQuickBooksInvoice, saveGuiaInvoiceLines } from "@/server/qb-import-actions";

export type BillingLine = { product: string; description: string; qty: number; rate: number; amount: number };

function money(value: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);
}

function isoDay(value: Date | null): string {
  if (!value) return "";
  return value.toISOString().slice(0, 10);
}

export function GuiaBilling({
  guiaId,
  agentKey,
  issued,
  pieces,
  chargeableKg,
  agreedRatePerKg,
  clientName,
  companyClients,
  selectedClientId,
  canEditRate,
  canInvoice,
  qboConnected,
  invoiceNumber,
  invoiceDate,
  invoiceAmount,
  qboInvoiceId,
  qboDocNumber,
  qboChargeableWeight = null,
  airlineInvoiceTotal = null,
  lines = [],
  invoiceTotal = null,
}: {
  guiaId: string;
  agentKey: string;
  issued: boolean;
  pieces: number;
  chargeableKg: number;
  agreedRatePerKg: number | null;
  clientName: string | null;
  companyClients?: GuiaClientOption[];
  selectedClientId?: string | null;
  canEditRate: boolean;
  canInvoice: boolean;
  qboConnected: boolean;
  invoiceNumber: string | null;
  invoiceDate: Date | null;
  invoiceAmount: number | null;
  qboInvoiceId: string | null;
  qboDocNumber: string | null;
  qboChargeableWeight?: number | null;
  airlineInvoiceTotal?: number | null;
  lines?: BillingLine[];
  invoiceTotal?: number | null;
}) {
  const company = companyTitle(agentKey);
  const lineTotal = lines.length ? Math.round(lines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100 : null;
  const estimate = invoiceTotal ?? lineTotal ?? (agreedRatePerKg != null && chargeableKg > 0 ? Math.round((chargeableKg * agreedRatePerKg + Number.EPSILON) * 100) / 100 : null);
  const qboDone = Boolean(qboInvoiceId && !qboInvoiceId.startsWith("pending:"));
  const qboPending = Boolean(qboInvoiceId?.startsWith("pending:"));

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div>
        <h2 className="font-display text-2xl">Factura {company}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          La factura lleva cada cargo: flete, pickup, handling, transfer, AWB, AES y otros. El total tiene que ser el de QuickBooks. La tarifa impresa en la guía no se usa.
        </p>
      </div>
      <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">Client</dt>
          <dd className="font-medium">{clientName || "No client saved"}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Chargeable kilos</dt>
          <dd className="font-medium">{chargeableKg || "—"}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Agreed rate</dt>
          <dd className="font-medium">{agreedRatePerKg != null ? `${money(agreedRatePerKg)} / kg` : "No agreed rate"}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Total de la factura</dt>
          <dd className="font-medium">{estimate != null ? money(estimate) : "—"}</dd>
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">{pieces} piezas</p>
      {canInvoice ? (
        <form action={saveGuiaInvoiceLines} className="space-y-2">
          <input type="hidden" name="guiaId" value={guiaId} />
          <input type="hidden" name="invoiceNo" value={qboDocNumber || invoiceNumber || ""} />
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-[0.08em] text-muted-foreground">
              <tr>
                <th className="py-1">Cargo</th>
                <th className="py-1">Descripción</th>
                <th className="py-1">Cantidad</th>
                <th className="py-1">Tarifa</th>
                <th className="py-1 text-right">Importe</th>
              </tr>
            </thead>
            <tbody>
              {[...lines, { product: "", description: "", qty: 1, rate: 0, amount: 0 }, { product: "", description: "", qty: 1, rate: 0, amount: 0 }].map((line, index) => (
                <tr key={`${line.product}-${index}`}>
                  <td className="py-1 pr-2">
                    <Input name="product" defaultValue={line.product} aria-label="Cargo" />
                  </td>
                  <td className="py-1 pr-2">
                    <Input name="description" defaultValue={line.description} aria-label="Descripción" />
                  </td>
                  <td className="py-1 pr-2">
                    <Input name="qty" inputMode="decimal" defaultValue={line.product ? line.qty : ""} aria-label="Cantidad" />
                  </td>
                  <td className="py-1 pr-2">
                    <Input name="rate" inputMode="decimal" defaultValue={line.product ? line.rate : ""} aria-label="Tarifa" />
                  </td>
                  <td className="py-1 text-right">{line.product ? money(line.amount) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Button type="submit" variant="outline">
            Guardar líneas de la factura
          </Button>
        </form>
      ) : null}
      {canInvoice ? (
        <form action={pullQuickBooksInvoice} className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="guiaId" value={guiaId} />
          <label className="space-y-1 text-sm">
            Número de factura QuickBooks
            <Input name="invoiceNo" defaultValue={qboDocNumber || invoiceNumber || ""} required />
          </label>
          <Button type="submit" variant="outline">
            Traer líneas de QuickBooks
          </Button>
        </form>
      ) : null}
      {canEditRate ? (
        companyClients && companyClients.length > 0 ? (
          <GuiaClientRateForm guiaId={guiaId} clients={companyClients} selectedId={selectedClientId ?? null} />
        ) : (
          <p className="text-sm text-muted-foreground">Save the client on the AWB to create it in {company}.</p>
        )
      ) : null}
      {invoiceNumber ? (
        <p className="text-sm">
          Factura {invoiceNumber}
          {invoiceDate ? ` · ${isoDay(invoiceDate)}` : ""}
          {invoiceAmount != null ? ` · ${money(invoiceAmount)}` : ""}
        </p>
      ) : null}
      {qboDone ? <p className="text-sm">Factura en QuickBooks {qboDocNumber || qboInvoiceId}.</p> : null}
      {qboPending ? <p className="text-sm text-stuck">The invoice for this AWB is already being created in QuickBooks.</p> : null}
      {canInvoice && issued ? (
        <form action={markGuiaInvoiced} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <input type="hidden" name="id" value={guiaId} />
          <div className="space-y-1">
            <Label htmlFor={`inv-${guiaId}`}>Invoice number</Label>
            <Input id={`inv-${guiaId}`} name="invoiceNumber" defaultValue={invoiceNumber ?? ""} required />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`date-${guiaId}`}>Date</Label>
            <Input id={`date-${guiaId}`} name="invoiceDate" type="date" defaultValue={isoDay(invoiceDate)} required />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`amt-${guiaId}`}>Amount USD</Label>
            <Input id={`amt-${guiaId}`} name="invoiceAmount" inputMode="decimal" defaultValue={invoiceAmount ?? estimate ?? ""} required />
          </div>
          <div className="flex items-end">
            <Button type="submit" variant="outline" className="w-full">
              Mark as invoiced
            </Button>
          </div>
        </form>
      ) : null}
      {canInvoice && issued ? (
        <form action={saveQboWeight} className="grid gap-3 sm:grid-cols-3">
          <input type="hidden" name="id" value={guiaId} />
          <div className="space-y-1">
            <Label htmlFor={`qbw-${guiaId}`}>QuickBooks chargeable kg</Label>
            <Input id={`qbw-${guiaId}`} name="qboChargeableWeight" inputMode="decimal" defaultValue={qboChargeableWeight ?? ""} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`air-${guiaId}`}>Airline invoice total ($)</Label>
            <Input id={`air-${guiaId}`} name="airlineInvoiceTotal" inputMode="decimal" defaultValue={airlineInvoiceTotal ?? ""} />
          </div>
          <div className="flex items-end">
            <Button type="submit" variant="outline" className="w-full">
              Save QuickBooks and airline amounts
            </Button>
          </div>
        </form>
      ) : null}
      {canInvoice && !issued ? <p className="text-sm text-muted-foreground">Issue the AWB before invoicing.</p> : null}
      {canInvoice && issued && !qboDone && !qboPending ? (
        <form action={createQboInvoice}>
          <input type="hidden" name="id" value={guiaId} />
          <Button type="submit">Create invoice in QuickBooks</Button>
          {qboConnected ? null : <p className="mt-2 text-xs text-muted-foreground">QuickBooks for {company} is not connected. The button does not create the invoice.</p>}
        </form>
      ) : null}
    </section>
  );
}
