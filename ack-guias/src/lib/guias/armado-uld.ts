import { cents } from "@/lib/guias/acct-engine";
import { awbDigits } from "@/lib/guias/acct-duplicates";

/** One row of ACK Armado (the ULD module), as the Registro tab stores it. COST is what the pallet cost. */
export type ArmadoRow = {
  date: string;
  awb: string;
  uld: string;
  service: string;
  cost: number;
  deleted: boolean;
};

/** The digits of an AWB, padded to 11 when Armado stored it without the leading zero. */
export function armadoAwbKey(value: string | null | undefined): string {
  const digits = awbDigits(value);
  if (digits.length === 10) return digits.padStart(11, "0");
  return digits;
}

function dayOfArmado(value: string): string {
  const text = value.trim();
  const iso = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  const serial = Number(text);
  if (Number.isFinite(serial) && serial > 20000 && serial < 80000) {
    const utc = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000;
    return new Date(utc).toISOString().slice(0, 10);
  }
  return "";
}

/** Reads the Registro values of ACK Armado. The header row is skipped. Deleted rows stay marked and are left out later. */
export function armadoRowsFromValues(values: string[][]): ArmadoRow[] {
  if (values.length === 0) return [];
  const head = values[0].map((cell) => cell.trim().toLowerCase());
  const col = (name: string, fallback: number) => {
    const index = head.indexOf(name);
    return index >= 0 ? index : fallback;
  };
  const fecha = col("fecha", 1);
  const awb = col("awb", 4);
  const uld = col("uld #", 5);
  const service = col("servicio", 3);
  const cost = col("cost", 8);
  const deleted = col("eliminado", 20);
  const rows: ArmadoRow[] = [];
  for (const line of values.slice(1)) {
    const key = armadoAwbKey(line[awb]);
    if (key.length < 10) continue;
    const amount = Number(String(line[cost] ?? "").replace(/[$,]/g, ""));
    rows.push({
      date: dayOfArmado(String(line[fecha] ?? "")),
      awb: key,
      uld: String(line[uld] ?? "").trim().toUpperCase(),
      service: String(line[service] ?? "").trim().toUpperCase(),
      cost: Number.isFinite(amount) ? amount : 0,
      deleted: Boolean(String(line[deleted] ?? "").trim()),
    });
  }
  return rows;
}

export type ArmadoShare = { awb: string; cost: number; ulds: string[] };

/**
 * The BUP cost of each AWB from ACK Armado. A pallet that carries several AWBs on the same day is charged once,
 * and that cost is split by chargeable weight. A repeated row of the same AWB on the same pallet counts once.
 * Breakdown rows stay on the AWB they name: they are not a shared build.
 */
export function allocateArmadoCosts(rows: ArmadoRow[], weightOf: (awb: string) => number): Map<string, ArmadoShare> {
  const live = rows.filter((row) => !row.deleted && row.cost > 0 && row.awb.length >= 10);
  const groups = new Map<string, ArmadoRow[]>();
  for (const row of live) {
    const shared = row.service === "BUP" && row.uld ? `${row.date}|${row.uld}|BUP` : `${row.date}|${row.awb}|${row.uld}|${row.service}|${row.cost}`;
    groups.set(shared, [...(groups.get(shared) ?? []), row]);
  }
  const shares = new Map<string, ArmadoShare>();
  const add = (awb: string, cost: number, uld: string) => {
    const current = shares.get(awb) ?? { awb, cost: 0, ulds: [] };
    current.cost = cents(current.cost + cost);
    if (uld && !current.ulds.includes(uld)) current.ulds.push(uld);
    shares.set(awb, current);
  };
  for (const group of groups.values()) {
    const awbs = [...new Set(group.map((row) => row.awb))];
    const uld = group[0]?.uld ?? "";
    if (awbs.length === 1) {
      add(awbs[0], group[0].cost, uld);
      continue;
    }
    const palletCost = Math.max(...group.map((row) => row.cost));
    const weights = awbs.map((awb) => ({ awb, weight: Math.max(0, weightOf(awb)) }));
    const total = weights.reduce((sum, item) => sum + item.weight, 0);
    if (total <= 0) {
      const each = cents(palletCost / awbs.length);
      awbs.forEach((awb, index) => add(awb, index === awbs.length - 1 ? cents(palletCost - each * (awbs.length - 1)) : each, uld));
      continue;
    }
    let assigned = 0;
    weights.forEach((item, index) => {
      const part = index === weights.length - 1 ? cents(palletCost - assigned) : cents((palletCost * item.weight) / total);
      assigned = cents(assigned + part);
      add(item.awb, part, uld);
    });
  }
  return shares;
}
