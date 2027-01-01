/**
 * An AWB that was loaded from the Sheet already has its accounting row, which is not linked to the AWB of the system.
 * Making the row of the AWB again counts its commission twice. These pure helpers find such pairs.
 */

/** The digits of an AWB number, so 045-56631875 and 04556631875 are the same. */
export function awbDigits(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "");
}

export type FreshRow = { id: string; awb: string; blocked: string | null };
export type OldRow = { id: string; awb: string };
export type DuplicatePair = { freshId: string; oldId: string | null; awb: string; blocked: string | null };

/**
 * For each row made from an AWB of the system, the row of the Sheet with the same AWB. A row with no twin is not listed. A pair
 * is blocked when the row of the system has an invoice or a commission already paid, or when several rows of the Sheet match.
 */
export function pairDuplicates(fresh: FreshRow[], old: OldRow[]): DuplicatePair[] {
  const byDigits = new Map<string, OldRow[]>();
  for (const row of old) {
    const key = awbDigits(row.awb);
    if (key.length !== 11) continue;
    byDigits.set(key, [...(byDigits.get(key) ?? []), row]);
  }
  const pairs: DuplicatePair[] = [];
  for (const row of fresh) {
    const matches = byDigits.get(awbDigits(row.awb)) ?? [];
    if (matches.length === 0) continue;
    const several = matches.length > 1 ? "Several rows of the Sheet have this AWB." : null;
    pairs.push({ freshId: row.id, oldId: matches.length === 1 ? matches[0].id : null, awb: row.awb, blocked: row.blocked ?? several });
  }
  return pairs;
}
