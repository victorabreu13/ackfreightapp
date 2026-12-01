"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { commissionOf } from "@/lib/guias/acct-import";
import { parseAmount } from "@/lib/guias/commission-edit";
import { addManualCommission } from "@/server/acct-actions";

const SELECT = "block h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const money = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);

/** Today in New York, as YYYY-MM-DD. */
function today(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

type Row = { payee: string; pct: string };

/**
 * The button and the form to add a commission by hand. It sits outside the form that marks commissions as paid. Only
 * administrators are shown it, and the server checks it again.
 */
export function AddCommission({ people, clients, defaultPerson }: { people: string[]; clients: string[]; defaultPerson: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [date, setDate] = useState(today);
  const [awb, setAwb] = useState("");
  const [client, setClient] = useState("");
  const [profit, setProfit] = useState("");
  const [invoiceNo, setInvoiceNo] = useState("");
  const [note, setNote] = useState("");
  const [clientPaid, setClientPaid] = useState(false);
  const [rows, setRows] = useState<Row[]>([
    { payee: defaultPerson, pct: "" },
    { payee: "", pct: "" },
    { payee: "", pct: "" },
  ]);

  const amount = profit.trim() === "" ? null : parseAmount(profit);
  const sum = rows.reduce((total, row) => total + (Number(row.pct.replace(/[%\s]/g, "")) || 0), 0);

  function setRow(index: number, change: Partial<Row>) {
    setRows(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
  }

  function reset() {
    setAwb("");
    setClient("");
    setProfit("");
    setInvoiceNo("");
    setNote("");
    setClientPaid(false);
    setDate(today());
    setRows([{ payee: defaultPerson, pct: "" }, { payee: "", pct: "" }, { payee: "", pct: "" }]);
  }

  function save() {
    setMessage(null);
    start(async () => {
      const result = await addManualCommission({ date, awb, client, profit, invoiceNo, note, clientPaid, splits: rows });
      if (!result.ok) {
        setMessage({ kind: "error", text: result.error });
        return;
      }
      setMessage({ kind: "ok", text: "Commission added." });
      reset();
      setOpen(false);
      router.refresh();
    });
  }

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" onClick={() => setOpen(true)}>
          Add commission
        </Button>
        {message?.kind === "ok" ? <span className="text-sm text-muted-foreground">{message.text}</span> : null}
      </div>
    );
  }

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div>
        <h2 className="font-display text-2xl">Add commission</h2>
        <p className="mt-1 text-sm text-muted-foreground">For what the system did not make: a job from the Sheet, a bonus, a correction. It is added as a shipment of its own, and the commission of each person is their percentage of its profit.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1.5">
          <Label htmlFor="mc-date">Date</Label>
          <Input id="mc-date" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mc-awb">AWB or reference</Label>
          <Input id="mc-awb" value={awb} onChange={(event) => setAwb(event.target.value)} maxLength={40} placeholder="045-12345678" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mc-client">Client</Label>
          <Input id="mc-client" value={client} onChange={(event) => setClient(event.target.value)} list="mc-clients" placeholder="Choose or type" />
          <datalist id="mc-clients">
            {clients.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mc-profit">Profit ($)</Label>
          <Input id="mc-profit" value={profit} onChange={(event) => setProfit(event.target.value)} inputMode="decimal" className={amount == null && profit.trim() !== "" ? "border-stuck" : ""} />
        </div>
      </div>

      <fieldset className="space-y-2 rounded-md border border-border p-3">
        <legend className="px-1 text-sm font-semibold">Who earns it</legend>
        {rows.map((row, index) => {
          const pct = Number(row.pct.replace(/[%\s]/g, "")) || 0;
          return (
            <div key={index} className="grid grid-cols-[1fr_7rem_8rem] items-center gap-2">
              <select value={row.payee} onChange={(event) => setRow(index, { payee: event.target.value })} aria-label="Person" className={SELECT}>
                <option value="">—</option>
                {people.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              <Input value={row.pct} onChange={(event) => setRow(index, { pct: event.target.value })} inputMode="decimal" placeholder="%" aria-label="Percent" />
              <span className="text-right text-sm font-medium">{row.payee && amount != null ? money(commissionOf(amount, pct)) : ""}</span>
            </div>
          );
        })}
        <p className={`text-xs ${sum > 100.0001 ? "text-stuck" : "text-muted-foreground"}`}>The percentages add up to {Math.round(sum * 100) / 100}%. They cannot be more than 100%.</p>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="mc-inv">Invoice #</Label>
          <Input id="mc-inv" value={invoiceNo} onChange={(event) => setInvoiceNo(event.target.value)} maxLength={40} />
        </div>
        <label className="flex items-end gap-2 pb-2 text-sm">
          <input type="checkbox" checked={clientPaid} onChange={(event) => setClientPaid(event.target.checked)} />
          The client already paid
        </label>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="mc-note">Note</Label>
          <textarea id="mc-note" value={note} onChange={(event) => setNote(event.target.value)} rows={2} maxLength={4000} className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm" />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={save} disabled={pending || sum > 100.0001}>
          {pending ? "Saving…" : "Add commission"}
        </Button>
        <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
          Cancel
        </Button>
        {message?.kind === "error" ? <span className="text-sm text-stuck">{message.text}</span> : null}
      </div>
    </section>
  );
}
