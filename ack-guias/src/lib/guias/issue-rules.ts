import { issueBlockReason } from "@/lib/guias/billing-rules";

/** An AWB cannot be issued without a rate: the air freight is charged by it, on the AWB and on the invoice. */
export const NO_RATE_MESSAGE = "Add the rate before issuing the AWB. It is in the AWB form, next to the chargeable kilos.";

export function hasRate(lines: Array<{ rate?: number | null }>): boolean {
  return lines.some((line) => typeof line.rate === "number" && Number.isFinite(line.rate) && line.rate > 0);
}

/** Why a draft cannot move to Issued. Existing issued AWBs are not checked again. */
export function issueReadyError(input: {
  client: string | null | undefined;
  bookedBy: string | null | undefined;
  dg: boolean;
  unNumbers: string | null | undefined;
  dgSpotRate: number | null | undefined;
  lines: Array<{ rate?: number | null }>;
}): string | null {
  return issueBlockReason({ ...input, hasRate: hasRate(input.lines) || Boolean(input.dg && input.dgSpotRate) });
}
