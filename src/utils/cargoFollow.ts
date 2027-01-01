import { AwbLine, CargoStatus, TripRequest } from "../types";
import { awbKey } from "./duplicateAwb";

/** Airline statuses dispatch and the customer can still set. */
export const AIRLINE_CARGO_STATUSES: CargoStatus[] = ["departed", "in_route", "arrived", "ready_for_pickup"];

function linesForKey(request: Pick<TripRequest, "awbLines">, key: string): AwbLine[] {
  return (request.awbLines ?? []).filter((line) => awbKey(line.awbNumber) === key);
}

/**
 * Picked up once the driver has the freight, Delivered once the AWB or the
 * trip is completed. Cancelled trips keep the airline status.
 */
export function followStatusForAwb(
  request: Pick<TripRequest, "status" | "awbLines">,
  awbNumber: string
): CargoStatus | null {
  if (request.status === "cancelled") return null;
  const key = awbKey(awbNumber);
  const lines = linesForKey(request, key);
  if (!key || lines.length === 0) return null;
  if (
    request.status === "completed" ||
    request.status === "invoiced" ||
    lines.every((line) => line.status === "completed")
  ) {
    return "delivered";
  }
  if (lines.some((line) => line.status === "picked_up" || line.status === "completed")) return "picked_up";
  return null;
}

/** What the AWB chip shows. A completed trip never keeps "Ready for pick up". */
export function effectiveCargoStatus(
  request: Pick<TripRequest, "status" | "awbLines" | "cargoStatus">,
  awbNumber: string
): CargoStatus | null {
  const follow = followStatusForAwb(request, awbNumber);
  if (follow) return follow;
  const saved = request.cargoStatus?.[awbKey(awbNumber)];
  return saved?.status ?? null;
}
