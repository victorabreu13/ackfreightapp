import { cents } from "@/lib/guias/acct-engine";
import { parseAmount } from "@/lib/guias/commission-edit";

/**
 * A commission added by hand, for what the system did not make: a shipment of the Sheet that was not loaded, a bonus, a
 * correction. It is a shipment of its own (source "manual") whose profit is the amount the commission is taken from, with the
 * share of each person on it. The profit is kept as an other charge, so the totals of the shipment add up and a report counts it.
 */

export type ManualCommissionInput = {
  /** YYYY-MM-DD. */
  date: string;
  /** The AWB or whatever names the job. */
  awb: string;
  client: string;
  /** The amount the percentages are taken from. */
  profit: string;
  invoiceNo: string;
  note: string;
  clientPaid: boolean;
  splits: Array<{ payee: string; pct: string }>;
};

export type ManualCommissionPlan =
  | { error: string }
  | {
      shipment: {
        date: string;
        client: string;
        awb: string;
        invoiceNo: string | null;
        note: string | null;
        clientPaid: boolean;
        profit: number;
      };
      splits: Array<{ payee: string; pct: number }>;
    };

export function planManualCommission(input: ManualCommissionInput, people: string[], clients: string[]): ManualCommissionPlan {
  const date = input.date.trim();
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(new Date(`${date}T00:00:00Z`).getTime());
  if (!valid) return { error: "The date is not valid." };
  const awb = input.awb.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!awb) return { error: "Type the AWB, or a reference that names the job." };
  const typed = input.client.trim().replace(/\s+/g, " ");
  if (!typed) return { error: "Type the client." };
  // A client that is already in Clients & team keeps its spelling.
  const client = clients.find((name) => name.toLowerCase() === typed.toLowerCase()) ?? typed.toUpperCase();
  const amount = input.profit.trim() === "" ? null : parseAmount(input.profit);
  if (amount == null) return { error: "Type the profit the commission is taken from, as a number." };
  if (amount === 0) return { error: "The profit cannot be 0." };

  const rows = input.splits.filter((row) => row.payee.trim() || row.pct.trim());
  if (rows.length === 0) return { error: "Choose who earns the commission and the percentage." };
  const splits: Array<{ payee: string; pct: number }> = [];
  let sum = 0;
  for (const row of rows) {
    const payee = people.find((name) => name === row.payee.trim());
    if (!payee) return { error: `${row.payee.trim() || "A person"} is not on the team. Add them under Clients & team first.` };
    if (splits.some((item) => item.payee === payee)) return { error: `${payee} is on the list twice.` };
    const text = row.pct.replace(/[%\s]/g, "");
    const pct = Number(text);
    if (text === "" || !Number.isFinite(pct) || pct <= 0 || pct > 100) return { error: `The percentage of ${payee} must be between 0 and 100.` };
    sum += pct;
    splits.push({ payee, pct });
  }
  if (sum > 100.0001) return { error: `The percentages add up to ${cents(sum)}%. They cannot be more than 100%.` };

  return {
    shipment: {
      date,
      client,
      awb,
      invoiceNo: input.invoiceNo.trim().slice(0, 40) || null,
      note: input.note.trim().slice(0, 4000) || null,
      clientPaid: input.clientPaid,
      profit: amount,
    },
    splits,
  };
}
