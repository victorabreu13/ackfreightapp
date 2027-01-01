import { cents } from "@/lib/guias/acct-engine";
import { commissionOf } from "@/lib/guias/acct-import";

/** Kope is $0.10 per chargeable kilo. */
export const KOPE_PER_KG = 0.1;

export const DEFAULT_SPLIT = { victor: 35, pamela: 10, ack: 55 } as const;

export type CostInput = {
  chw: number;
  /** Airline statement total. Null when it has not been entered. */
  airline: number | null;
  pickupNeeded: boolean;
  pickup: number | null;
  transferNeeded: boolean;
  transfer: number | null;
  bupNeeded: boolean;
  bup: number | null;
  insurance?: number;
  other?: number;
  kopeInCost?: boolean;
};

export type ProfitResult = {
  pending: boolean;
  missing: string[];
  invoiced: number;
  airline: number | null;
  pickup: number | null;
  transfer: number | null;
  bup: number | null;
  kope: number;
  insurance: number;
  other: number;
  costTotal: number | null;
  profit: number | null;
  victor: number | null;
  pamela: number | null;
  ack: number | null;
};

function known(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? cents(value) : null;
}

/**
 * Profit is the QuickBooks invoice total minus every real cost.
 * A required cost that is missing stays missing: it is never treated as $0, and the commission is not calculated.
 */
export function profitFromInvoice(invoiced: number, costs: CostInput, split: { victor: number; pamela: number; ack: number } = DEFAULT_SPLIT): ProfitResult {
  const billed = cents(invoiced);
  const airline = known(costs.airline);
  const pickup = costs.pickupNeeded ? known(costs.pickup) : 0;
  const transfer = costs.transferNeeded ? known(costs.transfer) : 0;
  const bup = costs.bupNeeded ? known(costs.bup) : 0;
  const kope = costs.kopeInCost === false ? 0 : cents(KOPE_PER_KG * costs.chw);
  const insurance = cents(costs.insurance ?? 0);
  const other = cents(costs.other ?? 0);
  const missing: string[] = [];
  if (airline == null) missing.push("aerolínea");
  if (pickup == null) missing.push("pickup");
  if (transfer == null) missing.push("transfer");
  if (bup == null) missing.push("BUP");
  const pending = missing.length > 0;
  if (pending) {
    return { pending, missing, invoiced: billed, airline, pickup, transfer, bup, kope, insurance, other, costTotal: null, profit: null, victor: null, pamela: null, ack: null };
  }
  const costTotal = cents((airline ?? 0) + (pickup ?? 0) + (transfer ?? 0) + (bup ?? 0) + kope + insurance + other);
  const profit = cents(billed - costTotal);
  return {
    pending: false,
    missing: [],
    invoiced: billed,
    airline,
    pickup,
    transfer,
    bup,
    kope,
    insurance,
    other,
    costTotal,
    profit,
    victor: commissionOf(profit, split.victor),
    pamela: commissionOf(profit, split.pamela),
    ack: commissionOf(profit, split.ack),
  };
}

/** The Pacifiko invoice of AWB 045-52890762: every QuickBooks line, not only the freight. */
export const PACIFIKO_2588_LINES = [
  { product: "AIRFREIGHT", qty: 850, rate: 1.58, amount: 1343 },
  { product: "PICKUP", qty: 1, rate: 75, amount: 75 },
  { product: "HANDLING", qty: 475, rate: 0.2, amount: 95 },
  { product: "AIRPORT TRANSFER", qty: 1, rate: 75, amount: 75 },
  { product: "AWB", qty: 1, rate: 50, amount: 50 },
] as const;

export function invoiceTotal(lines: Array<{ amount: number }>): number {
  return cents(lines.reduce((sum, line) => sum + line.amount, 0));
}
