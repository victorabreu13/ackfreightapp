import { AwbLine, TripRequest } from "../types";
import { awbKey } from "./duplicateAwb";
import { lineStage, TripStage } from "./tripStatus";

/** The stages a customer sees, in order. Invoiced is not one of them. */
export const CLIENT_TIMELINE: TripStage[] = [
  "requested",
  "assigned",
  "to_pickup",
  "in_transit",
  "delivered",
];

export interface ClientAwb {
  key: string;
  awbNumber: string;
  endCustomer: string;
  from: string;
  to: string;
  tripDate: string;
  pickupTime: string;
  pieces: number;
  kilograms: number;
  type: string;
  driverName: string;
  stage: TripStage;
  flight: string;
  origin: string;
  /** Set when this customer owns the trip request and may open it. */
  requestId: string | null;
}

export interface FeedAwbRow {
  awbNumber: string;
  endCustomer?: string;
  from?: string;
  to?: string;
  tripDate?: string;
  pickupTime?: string;
  pieces?: number;
  kilograms?: number;
  driverName?: string;
  stage?: string;
  flight?: string;
  origin?: string;
}

/** Trip-request status, with invoiced shown as delivered so a client never sees a billing state. */
export function clientStage(
  request: Pick<TripRequest, "status">,
  line: Pick<AwbLine, "status">
): TripStage {
  if (request.status === "cancelled") return "cancelled";
  if (request.status === "invoiced") return "delivered";
  return lineStage(line);
}

export function clientAwbsFromRequests(requests: TripRequest[]): ClientAwb[] {
  const rows: ClientAwb[] = [];
  for (const request of requests) {
    for (const line of request.awbLines ?? []) {
      const key = awbKey(line.awbNumber);
      if (!key) continue;
      const meta = request.kopeLines?.[key];
      rows.push({
        key,
        awbNumber: line.awbNumber,
        endCustomer: meta?.endCustomer || "",
        from: request.from,
        to: request.to,
        tripDate: request.tripDate,
        pickupTime: request.pickupTime || "",
        pieces: Number(line.qtyPieces) || 0,
        kilograms: Number(line.kilograms) || 0,
        type: line.type,
        driverName: line.assignedDriverName || "",
        stage: clientStage(request, line),
        flight: meta?.flight || "",
        origin: meta?.origin || "",
        requestId: request.id,
      });
    }
  }
  return rows.sort((a, b) => (b.tripDate + a.awbNumber).localeCompare(a.tripDate + b.awbNumber));
}

const STAGES = new Set<TripStage>([
  "requested",
  "assigned",
  "to_pickup",
  "in_transit",
  "delivered",
  "cancelled",
]);

/** Rows from getMyAwbTracking, skipping any AWB this customer already owns. */
export function mergeAwbRows(own: ClientAwb[], extra: FeedAwbRow[]): ClientAwb[] {
  const seen = new Set(own.map((row) => row.key));
  const added: ClientAwb[] = [];
  for (const row of extra) {
    const key = awbKey(row.awbNumber);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const stage = STAGES.has(row.stage as TripStage) ? (row.stage as TripStage) : "requested";
    added.push({
      key,
      awbNumber: row.awbNumber,
      endCustomer: row.endCustomer || "",
      from: row.from || "",
      to: row.to || "",
      tripDate: row.tripDate || "",
      pickupTime: row.pickupTime || "",
      pieces: Number(row.pieces) || 0,
      kilograms: Number(row.kilograms) || 0,
      type: "Loose",
      driverName: row.driverName || "",
      stage,
      flight: row.flight || "",
      origin: row.origin || "",
      requestId: null,
    });
  }
  return [...own, ...added].sort((a, b) => (b.tripDate + a.awbNumber).localeCompare(a.tripDate + b.awbNumber));
}
