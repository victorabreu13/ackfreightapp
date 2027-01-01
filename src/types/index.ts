export type UserRole = "admin" | "driver" | "customer";

export const ULD_TYPES = [
  "Loose",
  "Skid",
  "PMC",
  "FQA",
  "PAG",
  "DQF",
  "ALF",
  "AKE",
] as const;

export type UldType = (typeof ULD_TYPES)[number];

export type DriverPayType = "perTrip" | "perKilogram" | "perUld";

export const AWB_PRIORITIES = ["Low", "Normal", "High"] as const;
export type AwbPriority = (typeof AWB_PRIORITIES)[number];

export interface UserProfile {
  uid: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: number;
  pushToken?: string;
  payType?: DriverPayType; // driver payroll basis, admin-configured
  dailyMinPayFrom?: string; // YYYY-MM-DD: first day the daily minimum applies (empty = from the start)
  dailyMinPayUntil?: string; // YYYY-MM-DD: last day it applies (empty = still applies)
  dailyMinPay?: number; // driver payroll: minimum paid for any day they work, topped up if trips earn less (0 = none)
  payRate?: number; // dollars per trip, per kilogram, or per ULD, depending on payType
  billType?: DriverPayType; // customer billing basis, admin-configured (same shape as driver pay)
  billRate?: number; // dollars per trip, per kilogram, or per ULD, depending on billType
  quickbooksCustomerId?: string; // set by the server once this customer exists in QuickBooks
  active?: boolean; // undefined/true = active; admin-set false also disables their Auth login
  onDuty?: boolean; // driver job-board visibility; only true means on duty
}

export interface ProofFile {
  url: string;
  name: string;
  kind: "image" | "document";
}

export interface Trip {
  id: string;
  driverId: string;
  driverName: string;
  driverEmail: string;
  date: string; // YYYY-MM-DD
  timeStart: string; // HH:mm
  timeFinish: string; // HH:mm
  from: string;
  to: string;
  qty: number;
  unitTypes: UldType[]; // one entry per unit, length === qty
  uldNumbers: string[]; // one entry per unit, length === qty
  awbNumber: string;
  kilograms: number; // total weight moved on this trip, used for per-kg payroll
  uldCount?: number; // ULDs moved (non-loose pieces), used for per-ULD payroll; older trips lack it
  notes: string;
  proofFiles: ProofFile[];
  signature?: ProofFile | null; // delivery signature, stored beside the proof files
  signatureStrokes?: number[][][]; // normalized 0–1 strokes so the customer can see it
  paid: boolean; // driver payroll status for this trip, admin-toggled
  invoiced?: boolean; // admin-toggled directly; also true whenever the trip's
  // originating trip request (if any) has been invoiced
  createdAt: number;
}

export type NewTripInput = Omit<Trip, "id" | "createdAt" | "paid">;

export interface DeletedTrip {
  id: string;
  trip: Trip;
  tripId: string;
  deletedBy: { uid: string; name: string; email: string; role: string };
  deletedAt: number;
  restoredAt?: number;
  restoredBy?: string;
}

export const TRIP_REQUEST_STATUSES = [
  "submitted",
  "assigned",
  "in_progress",
  "completed",
  "invoiced",
  "cancelled",
] as const;

export type TripRequestStatus = (typeof TRIP_REQUEST_STATUSES)[number];

export const AWB_LINE_STATUSES = [
  "submitted",
  "assigned",
  "accepted",
  "in_progress",
  "picked_up",
  "completed",
] as const;

export type AwbLineStatus = (typeof AWB_LINE_STATUSES)[number];

export interface RequestFile {
  url: string;
  name: string;
}

// Where the driver was when an AWB was started / picked up / completed. "device" is
// the phone's own GPS fix; "last ping" is the last live location the server had.
// Internal chat between admins and one driver (conversations/{driverId}).
export interface Conversation {
  driverId: string;
  driverName: string;
  lastMessage: string;
  lastAt: number;
  lastSenderRole: "admin" | "driver";
  lastSenderName?: string;
  unreadForDriver?: number;
  unreadForAdmin?: number;
}

export interface ChatMessage {
  id: string;
  text: string;
  senderId: string;
  senderName: string;
  senderRole: "admin" | "driver";
  createdAt: number;
}

export interface LocationStamp {
  lat: number;
  lng: number;
  at: number;
  source: "device" | "last ping";
  accuracy?: number;
}

export interface AwbLine {
  awbNumber: string;
  qtyPieces: number;
  type: UldType;
  kilograms: number;
  lengthIn?: number | null;
  widthIn?: number | null;
  heightIn?: number | null;
  hazmat?: boolean;
  unNumber?: string | null;
  hazmatClass?: string | null;
  awbFile: RequestFile | null;
  loaFile: RequestFile | null;
  doFile: RequestFile | null; // Delivery Order / Delivery Ticket
  assignedDriverId: string | null;
  assignedDriverName: string | null;
  status: AwbLineStatus;
  tripLogId?: string; // set once this line is completed, links to the driver's Trip Log entry
  startedAt?: number; // stamped when this line flips to in_progress, powers the Drivers Available screen
  acceptedAt?: number;
  pickedUpAt?: number;
  startedLocation?: LocationStamp;
  pickedUpLocation?: LocationStamp;
  completedLocation?: LocationStamp;
  priority: AwbPriority;
}

export interface DriverLocation {
  lat: number;
  lng: number;
  updatedAt: number;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export interface RouteEstimate {
  miles: number | null;
  driveMinutes: number | null;
  approximate?: boolean;
  origin?: LatLng | null;
  destination?: LatLng | null;
}

export interface PayBreakdownLine {
  label: string;
  amount: number;
}

export interface PublicPayOffer {
  amount: number | null;
  currency: string;
  status: "quoted" | "unset";
  source: "rule" | "override" | "unset";
  breakdown: PayBreakdownLine[];
  tripType: "airport" | "skid" | "uld" | null;
}

export interface PayAgreement {
  percentOfQuote: number | null;
  flatByType: { uld: number | null; skid: number | null; airport: number | null };
  base: number | null;
  perMile: number | null;
  perUld: number | null;
  perSkid: number | null;
  extras: {
    waitFreeMinutes: number | null;
    waitPer15Min: number | null;
    hazmat: number | null;
    afterHours: number | null;
    afterHoursStart: string;
    afterHoursEnd: string;
  };
}

export interface PayAgreementLog {
  id: string;
  driverId: string;
  at: number;
  adminUid: string;
  adminName: string;
}

export interface PayAdjustment {
  amount: number;
  reason: string;
  at: number;
  byUid: string;
  byName: string;
}

export interface AwbPay extends PublicPayOffer {
  requestId: string;
  awbIndex: number;
  driverId: string;
  awbNumber: string;
  from: string;
  to: string;
  tripDate: string;
  pickupTime: string;
  qtyPieces: number;
  type: string;
  kilograms: number;
  hazmat: boolean;
  miles: number | null;
  driveMinutes: number | null;
  milesApproximate: boolean;
  origin?: LatLng | null;
  destination?: LatLng | null;
  waitAmount: number;
  locked: boolean;
  lockedAt?: number;
  adjustment: PayAdjustment | null;
  computedAt: number;
}

export interface AwbPayOverride {
  requestId: string;
  awbIndex: number;
  amount: number;
  reason: string;
  byUid?: string;
  byName?: string;
  at: number;
}

export interface CounterSend {
  email: string;
  sentAt: number;
  sentBy: string;
  documents: number;
}

// Where an AWB's cargo is, set by dispatch or the customer (the server writes it).
export type CargoStatus = "departed" | "in_route" | "arrived" | "ready_for_pickup" | "picked_up" | "delivered";

export const CARGO_STATUS_LABELS: Record<CargoStatus, string> = {
  departed: "Departed",
  in_route: "In route",
  arrived: "Arrived",
  ready_for_pickup: "Ready for pick up",
  picked_up: "Picked up",
  delivered: "Delivered",
};

export interface CargoStatusEntry {
  status: CargoStatus;
  updatedAt: number;
  byName: string;
}

export interface TripRequest {
  counterSends?: CounterSend[]; // each time an admin emailed the documents to a counter
  // Keyed by the AWB number without spaces or dashes (see utils/duplicateAwb awbKey).
  cargoStatus?: Record<string, CargoStatusEntry>;
  id: string;
  customerId: string;
  customerName: string; // denormalized, fixed at submit
  customerEmail: string;
  submittedAt: number; // fixed
  tripDate: string; // YYYY-MM-DD, editable
  from: string;
  pickupTime: string; // HH:mm, editable
  to: string;
  personRequesting: string;
  notes?: string; // optional free-text note from the customer to admins/drivers
  awbLines: AwbLine[]; // 1..10 entries
  importFeeFiles: RequestFile[]; // shared across AWBs
  assignedDriverIds: string[];
  assignedDriverNames: string[];
  status: TripRequestStatus;
  tripLogId?: string; // set once completed, links to the created Trip
  quickbooksInvoiceId?: string; // set once invoiced via QuickBooks
  quickbooksInvoiceNumber?: string | null; // QuickBooks DocNumber, saved on invoices created from now on
  invoicedAt?: number;
  // Live location per driver, while they have at least one AWB line on this
  // request in progress. Keyed by driver uid — a request can have more than
  // one driver active on different AWB lines at once. Only ever holds each
  // driver's current position, no history.
  driverLocations?: Record<string, DriverLocation>;
  // Snapshot of the customer's bill rate at submit. Null amount means no quote.
  quotedAmount?: number | null;
  quoteStatus?: "quoted" | "no quote";
  quoteBasis?: DriverPayType | null;
  leadId?: string;
  // Set by the Kope inbound sync. Absent on trips people typed in.
  source?: string;
  kopeGroup?: {
    key: string;
    tripDate: string;
    pickupTime: string;
    from: string;
    to: string;
    notes: string;
  };
  // Keyed by AWB digits (utils/duplicateAwb awbKey). End customer is Kope's
  // client (IVI, Temu, …), not the billed account.
  kopeLines?: Record<
    string,
    {
      id?: string;
      version?: string;
      pieces?: number;
      kilograms?: number;
      endCustomer?: string;
      flight?: string;
      origin?: string;
      feedStatus?: string;
      eta?: string | null;
      arrivedAt?: string | null;
    }
  >;
  routeEstimate?: RouteEstimate | null;
  createdAt: number;
  updatedAt: number;
}

export type NewTripRequestInput = Omit<
  TripRequest,
  "id" | "createdAt" | "updatedAt"
>;

export function newAwbLine(): AwbLine {
  return {
    awbNumber: "",
    qtyPieces: 1,
    type: "Loose",
    kilograms: 0,
    awbFile: null,
    loaFile: null,
    doFile: null,
    lengthIn: null,
    widthIn: null,
    heightIn: null,
    hazmat: false,
    unNumber: null,
    hazmatClass: null,
    assignedDriverId: null,
    assignedDriverName: null,
    status: "submitted",
    priority: "Normal",
  };
}

// The trip's overall status and assignedDriverIds/Names are derived from its
// AWB lines, which are the real source of truth now that each line can go to
// a different driver — call this any time awbLines changes and write the
// result alongside it.
export function computeTripRequestRollup(awbLines: AwbLine[]): {
  status: TripRequestStatus;
  assignedDriverIds: string[];
  assignedDriverNames: string[];
} {
  const assignedDriverIds = [
    ...new Set(awbLines.map((l) => l.assignedDriverId).filter((id): id is string => !!id)),
  ];
  const assignedDriverNames = [
    ...new Set(
      awbLines.map((l) => l.assignedDriverName).filter((name): name is string => !!name)
    ),
  ];

  let status: TripRequestStatus = "submitted";
  if (awbLines.length > 0 && awbLines.every((l) => l.status === "completed")) {
    status = "completed";
  } else if (
    awbLines.some(
      (l) => l.status === "in_progress" || l.status === "picked_up" || l.status === "completed"
    )
  ) {
    status = "in_progress";
  } else if (awbLines.some((l) => l.status === "assigned" || l.status === "accepted")) {
    status = "assigned";
  }

  return { status, assignedDriverIds, assignedDriverNames };
}
