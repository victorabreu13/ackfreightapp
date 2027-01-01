import {
  collection,
  deleteField,
  doc,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { HttpsCallable, httpsCallable } from "firebase/functions";
import { auth, db, functions } from "../firebase/config";
import {
  AwbLine,
  AwbPriority,
  CargoStatus,
  CargoStatusEntry,
  NewTripRequestInput,
  PublicPayOffer,
  TripRequest,
  UldType,
} from "../types";
import { applyAwbAssignment } from "../utils/awbMutations";
import { markInvoicedUpdate, notInvoicedStatus } from "../utils/invoicing";

// Force a fresh ID token before calling, and retry once on "unauthenticated":
// on native the cached token can lag behind sign-in state, which makes a
// callable function see no auth even though the user is logged in. Mirrors
// the same helper in services/trips.ts.
async function callWithFreshToken<Req, Res>(
  fn: HttpsCallable<Req, Res>,
  data: Req
): Promise<Res> {
  if (auth.currentUser) {
    await auth.currentUser.getIdToken();
  }
  try {
    const result = await fn(data);
    return result.data;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "functions/unauthenticated" && auth.currentUser) {
      await auth.currentUser.getIdToken(true);
      const retry = await fn(data);
      return retry.data;
    }
    throw err;
  }
}

const tripRequestsCollection = collection(db, "tripRequests");

// A trip request's id is needed as part of the storage path for its
// documents before the Firestore doc itself exists, so callers generate the
// id first (this just allocates one client-side, no write happens), upload
// files to tripRequestDocs/{customerId}/{id}/..., then call createTripRequest.
export function newTripRequestId(): string {
  return doc(tripRequestsCollection).id;
}

export async function createTripRequest(
  id: string,
  input: NewTripRequestInput
): Promise<void> {
  const now = Date.now();
  await setDoc(doc(db, "tripRequests", id), {
    ...input,
    createdAt: now,
    updatedAt: now,
  });
}

export async function updateTripRequest(
  requestId: string,
  changes: Partial<
    Pick<
      TripRequest,
      | "tripDate"
      | "from"
      | "pickupTime"
      | "to"
      | "personRequesting"
      | "notes"
      | "awbLines"
      | "importFeeFiles"
    >
  >
): Promise<void> {
  await updateDoc(doc(db, "tripRequests", requestId), {
    ...changes,
    updatedAt: Date.now(),
  });
}

export async function cancelTripRequest(requestId: string): Promise<void> {
  await updateDoc(doc(db, "tripRequests", requestId), {
    status: "cancelled",
    updatedAt: Date.now(),
  });
}

// A single request's own detail screens (Dispatch, customer, driver) held a
// static snapshot from navigation params — fine for most fields, but it
// means live tracking would never actually update once you opened the
// screen. This gives those screens a live subscription instead.
export function subscribeToTripRequest(
  requestId: string,
  onChange: (request: TripRequest) => void,
  onError: (error: Error) => void
) {
  return onSnapshot(
    doc(db, "tripRequests", requestId),
    (snap) => {
      if (snap.exists()) {
        onChange({ id: snap.id, ...snap.data() } as TripRequest);
      }
    },
    onError
  );
}

export function subscribeToCustomerTripRequests(
  customerId: string,
  onChange: (requests: TripRequest[]) => void,
  onError: (error: Error) => void
) {
  const q = query(
    tripRequestsCollection,
    where("customerId", "==", customerId),
    orderBy("createdAt", "desc")
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const requests = snapshot.docs.map(
        (d) => ({ id: d.id, ...d.data() } as TripRequest)
      );
      onChange(requests);
    },
    onError
  );
}

// Dispatch (admin) — sees every customer's requests.
export function subscribeToAllTripRequests(
  onChange: (requests: TripRequest[]) => void,
  onError: (error: Error) => void
) {
  const q = query(tripRequestsCollection, orderBy("createdAt", "desc"));
  return onSnapshot(
    q,
    (snapshot) => {
      const requests = snapshot.docs.map(
        (d) => ({ id: d.id, ...d.data() } as TripRequest)
      );
      onChange(requests);
    },
    onError
  );
}

// Admin has unrestricted write access to tripRequests (see firestore.rules),
// so this stays a direct client write rather than a Cloud Function — the
// transaction just guards against two admins assigning at nearly the same
// moment from clobbering each other's read-modify-write of the array.
export async function assignAwbDriver(
  requestId: string,
  awbIndex: number,
  driverId: string | null,
  driverName: string | null
): Promise<void> {
  const ref = doc(db, "tripRequests", requestId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Trip request not found.");
    const data = snap.data() as TripRequest;
    const assigned = applyAwbAssignment(data.awbLines, awbIndex, driverId, driverName);
    const { previousDriverId, awbLines } = assigned;
    const updates: Record<string, unknown> = {
      awbLines,
      status: assigned.status,
      assignedDriverIds: assigned.assignedDriverIds,
      assignedDriverNames: assigned.assignedDriverNames,
      updatedAt: Date.now(),
    };
    // Reassigning a line away from a driver who was mid-trip on it (this is
    // allowed — e.g. swapping in a replacement driver) can leave their pin
    // stuck on the live tracking map if this was their only in-progress line
    // on the request. Clear it in that case so the map doesn't keep showing
    // someone no longer working this request.
    if (
      previousDriverId &&
      previousDriverId !== driverId &&
      !awbLines.some(
        (l) =>
          l.assignedDriverId === previousDriverId &&
          (l.status === "in_progress" || l.status === "picked_up")
      )
    ) {
      updates[`driverLocations.${previousDriverId}`] = deleteField();
    }
    tx.update(ref, updates);
  });
}

const updateAwbDetailsFn = httpsCallable<
  { requestId: string; awbIndex: number; qtyPieces?: number; kilograms?: number; type?: UldType },
  {
    success: boolean;
    line: { qtyPieces: number; kilograms: number; type: UldType };
    tripLogUpdated: boolean;
    payLocked: boolean;
  }
>(functions, "updateAwbDetails");

// Admin-only: fixes an AWB's pieces, kilograms or ULD type. The quote, the driver's open
// pay and (for a completed AWB) the trip log in Payroll follow; the server refuses a
// trip already paid or invoiced.
export async function updateAwbDetails(
  requestId: string,
  awbIndex: number,
  changes: { qtyPieces?: number; kilograms?: number; type?: UldType }
) {
  return callWithFreshToken(updateAwbDetailsFn, { requestId, awbIndex, ...changes });
}

const reopenTripRequestFn = httpsCallable<{ requestId: string }, { success: boolean; status: TripRequest["status"] }>(
  functions,
  "reopenTripRequest"
);

// Admin-only: brings a cancelled trip request back with the status its AWBs have.
export async function reopenTripRequest(requestId: string) {
  return callWithFreshToken(reopenTripRequestFn, { requestId });
}

const setCargoStatusFn = httpsCallable<
  { requestId: string; awbNumber: string; status: CargoStatus | "" },
  { success: boolean; value: CargoStatusEntry | null }
>(functions, "setCargoStatus");

// Admin or owning customer: where this AWB's cargo is ("" clears it).
export async function setCargoStatus(requestId: string, awbNumber: string, status: CargoStatus | "") {
  return callWithFreshToken(setCargoStatusFn, { requestId, awbNumber, status });
}

export async function updateAwbPriority(
  requestId: string,
  awbIndex: number,
  priority: AwbPriority
): Promise<void> {
  const ref = doc(db, "tripRequests", requestId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Trip request not found.");
    const data = snap.data() as TripRequest;
    const awbLines: AwbLine[] = data.awbLines.map((line, i) =>
      i === awbIndex ? { ...line, priority } : line
    );
    tx.update(ref, { awbLines, updatedAt: Date.now() });
  });
}

export async function setTripRequestStatus(
  requestId: string,
  status: TripRequest["status"]
): Promise<void> {
  await updateDoc(doc(db, "tripRequests", requestId), {
    status,
    updatedAt: Date.now(),
  });
}

// Manual "Mark as invoiced" (Dispatch only; rules already let admins update
// trip requests). Same status the QuickBooks callable sets.
export async function markTripRequestInvoiced(requestId: string): Promise<void> {
  await updateDoc(doc(db, "tripRequests", requestId), markInvoicedUpdate(Date.now()));
}

// Undo a manual "Mark as invoiced": back to the AWB rollup (normally
// "completed"), so the trip returns to To Invoice / Pending invoice.
export async function markTripRequestNotInvoiced(
  request: Pick<TripRequest, "id" | "awbLines">
): Promise<void> {
  await updateDoc(doc(db, "tripRequests", request.id), {
    status: notInvoicedStatus(request),
    invoicedAt: deleteField(),
    updatedAt: Date.now(),
  });
}

export function subscribeToDriverTripRequests(
  driverId: string,
  onChange: (requests: TripRequest[]) => void,
  onError: (error: Error) => void
) {
  const q = query(
    tripRequestsCollection,
    where("assignedDriverIds", "array-contains", driverId),
    orderBy("createdAt", "desc")
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const requests = snapshot.docs.map(
        (d) => ({ id: d.id, ...d.data() } as TripRequest)
      );
      onChange(requests);
    },
    onError
  );
}

// The phone's exact position, sent with start / pick up / complete so the trip keeps
// a record of where each happened. Optional: without it the server uses the last ping.
export interface Fix {
  lat: number;
  lng: number;
  accuracy?: number;
}

const startMyAwbLinesFn = httpsCallable<{ requestId: string; location?: Fix }, { success: boolean }>(
  functions,
  "startMyAwbLines"
);

export async function startMyAwbLines(requestId: string, location?: Fix): Promise<void> {
  await callWithFreshToken(startMyAwbLinesFn, { requestId, location });
}

const removeAwbLineFn = httpsCallable<
  { requestId: string; awbIndex: number },
  { success: boolean }
>(functions, "removeAwbLine");

// Admin-only: takes one AWB off a trip request (server refuses lines already
// on the road or completed, and the last remaining line).
export async function removeAwbLine(requestId: string, awbIndex: number): Promise<void> {
  await callWithFreshToken(removeAwbLineFn, { requestId, awbIndex });
}

const adminCompleteAwbLinesFn = httpsCallable<
  { requestId: string; awbIndexes: number[]; onDuplicate?: "merge" },
  { success: boolean }
>(functions, "adminCompleteAwbLines");

// Admin-only: marks AWBs completed on the assigned driver's behalf and logs the
// trip for that driver (ULD numbers left blank).
export async function adminCompleteAwbLines(
  requestId: string,
  awbIndexes: number[],
  onDuplicate?: "merge"
): Promise<void> {
  await callWithFreshToken(adminCompleteAwbLinesFn, { requestId, awbIndexes, onDuplicate });
}

export interface BulkAwbInput {
  awbNumber: string;
  qtyPieces: number;
  kilograms: number;
  type: UldType;
  hazmat: boolean;
  unNumber: string;
  awbFile: { url: string; name: string } | null;
  loaFile: { url: string; name: string } | null;
  doFile: { url: string; name: string } | null;
}

const createBulkTripRequestFn = httpsCallable<
  {
    requestId: string;
    customerId?: string;
    tripDate: string;
    from: string;
    to: string;
    pickupTime: string;
    personRequesting: string;
    notes: string;
    awbLines: BulkAwbInput[];
    importFeeFiles: { url: string; name: string }[];
  },
  { id: string; created: boolean }
>(functions, "createBulkTripRequest");

// One trip request with many AWBs (up to 100), documents already uploaded. A function
// rather than a direct write: Firestore's rules cap a customer's own writes at 10 AWBs.
export async function createBulkTripRequest(input: {
  requestId: string;
  customerId?: string;
  tripDate: string;
  from: string;
  to: string;
  pickupTime: string;
  personRequesting: string;
  notes: string;
  awbLines: BulkAwbInput[];
  importFeeFiles: { url: string; name: string }[];
}) {
  return callWithFreshToken(createBulkTripRequestFn, input);
}

const extractAwbDetailsFn = httpsCallable<
  { contentBase64: string },
  { awbNumber: string | null; pieces: number | null; kilograms: number | null }
>(functions, "extractAwbDetails");

// Claude reads an AWB document and returns its number, total pieces and total kilograms
// (null where unreadable). A suggestion for the person to check, not a fact.
export async function extractAwbDetails(contentBase64: string) {
  return callWithFreshToken(extractAwbDetailsFn, { contentBase64 });
}

const addAwbLinesFn = httpsCallable<
  {
    requestId: string;
    awbLines: { awbNumber: string; qtyPieces: number; kilograms: number; type: UldType; hazmat: boolean; unNumber: string }[];
    driverId?: string | null;
  },
  { success: boolean; added: number; driverName: string | null }
>(functions, "addAwbLines");

// Adds AWBs to a submitted trip request: dispatch any time, the owning customer
// until it is completed. They follow the trip's driver; dispatch can pick another
// driver (or null for nobody) with `choice`.
export async function addAwbLines(
  requestId: string,
  awbLines: { awbNumber: string; qtyPieces: number; kilograms: number; type: UldType; hazmat: boolean; unNumber: string }[],
  choice?: { driverId: string | null }
) {
  return callWithFreshToken(addAwbLinesFn, { requestId, awbLines, ...(choice ?? {}) });
}

const reassignCompletedAwbFn = httpsCallable<
  { requestId: string; awbIndex: number; driverId: string },
  { success: boolean; movedIndexes: number[]; driverId: string; driverName: string; adjustmentsCleared: number }
>(functions, "reassignCompletedAwb");

// Admin-only: changes the driver of a completed AWB. The driver's trip log and
// pay record move with it, so Payroll and the trip counts follow. AWBs that
// share that trip log move together; the server refuses a trip already paid.
export async function reassignCompletedAwb(requestId: string, awbIndex: number, driverId: string) {
  return callWithFreshToken(reassignCompletedAwbFn, { requestId, awbIndex, driverId });
}

const updateAwbDocumentFn = httpsCallable<
  { requestId: string; awbIndex: number; slot: "awb" | "loa" | "do" | "fee"; file: { url: string; name: string } },
  { success: boolean }
>(functions, "updateAwbDocument");

// Admin or the owning customer: attach or replace an AWB's document after submit.
export async function updateAwbDocument(
  requestId: string,
  awbIndex: number,
  slot: "awb" | "loa" | "do" | "fee",
  file: { url: string; name: string }
): Promise<void> {
  await callWithFreshToken(updateAwbDocumentFn, { requestId, awbIndex, slot, file });
}

const zipRequestDocumentsFn = httpsCallable<
  { requestId: string; items?: { awbIndex: number; slot: "awb" | "loa" | "do" | "fee" }[] },
  { url: string; count: number }
>(functions, "zipRequestDocuments");

// One zip of a request's documents (all of them, or just the picked ones). Returns the download link.
export async function zipRequestDocuments(
  requestId: string,
  items?: { awbIndex: number; slot: "awb" | "loa" | "do" | "fee" }[]
): Promise<{ url: string; count: number }> {
  return callWithFreshToken(zipRequestDocumentsFn, { requestId, items });
}

const sendDocumentsToCounterFn = httpsCallable<
  { requestId: string; email: string; items?: { awbIndex: number; slot: "awb" | "loa" | "do" | "fee" }[] },
  { success: boolean; documents: number }
>(functions, "sendDocumentsToCounter");

// Admin-only: emails all of a request's documents (one zip) to the given address.
export async function sendDocumentsToCounter(
  requestId: string,
  email: string,
  items?: { awbIndex: number; slot: "awb" | "loa" | "do" | "fee" }[]
): Promise<{ documents: number }> {
  return callWithFreshToken(sendDocumentsToCounterFn, { requestId, email, items });
}

const mergeRequestDocumentsFn = httpsCallable<
  { requestId: string; items?: { awbIndex: number; slot: "awb" | "loa" | "do" | "fee" }[] },
  { url: string; pages: number; skipped: number; documents: number }
>(functions, "mergeRequestDocuments");

export type DocSlot = "awb" | "loa" | "do" | "fee";

const downloadMergedTripDocumentsFn = httpsCallable<
  {
    requestIds?: string[];
    slots?: DocSlot[];
    itemsByRequest?: Record<string, { awbIndex: number; slot: DocSlot }[]>;
    quickbooksInvoiceId?: string;
    quickbooksInvoiceNumber?: string;
  },
  {
    url: string;
    fileName: string;
    parts: number;
    pages: number;
    compressed: boolean;
    skipped: string[];
    documents: number;
  }
>(functions, "downloadMergedTripDocuments");

/** One PDF of one or more trips. Over 20 MB the server compresses or splits it. */
export async function downloadMergedTripDocuments(input: {
  requestIds?: string[];
  slots?: DocSlot[];
  itemsByRequest?: Record<string, { awbIndex: number; slot: DocSlot }[]>;
  quickbooksInvoiceId?: string;
  quickbooksInvoiceNumber?: string;
}): Promise<{
  url: string;
  fileName: string;
  parts: number;
  pages: number;
  compressed: boolean;
  skipped: string[];
  documents: number;
}> {
  return callWithFreshToken(downloadMergedTripDocumentsFn, input);
}

// Admin-only: all (or the picked) documents merged into one PDF, ready to print.
export async function mergeRequestDocuments(
  requestId: string,
  items?: { awbIndex: number; slot: "awb" | "loa" | "do" | "fee" }[]
): Promise<{ url: string; pages: number; skipped: number; documents: number }> {
  return callWithFreshToken(mergeRequestDocumentsFn, { requestId, items });
}

const updateTripDetailsFn = httpsCallable<
  { requestId: string; tripDate: string; pickupTime: string; from: string; to: string },
  { success: boolean; changed: boolean; emailed: boolean }
>(functions, "updateTripDetails");

// Admin-only: change a submitted request's date, pick up time, From or To. The
// customer is emailed what changed.
export async function updateTripDetails(
  requestId: string,
  details: { tripDate: string; pickupTime: string; from: string; to: string }
): Promise<{ changed: boolean; emailed: boolean }> {
  return callWithFreshToken(updateTripDetailsFn, { requestId, ...details });
}

const mergeDuplicateRequestsFn = httpsCallable<
  { keepRequestId: string; mergeRequestId: string },
  {
    success: boolean;
    copied: string[];
    importFeeAdded: number;
    conflicts: string[];
    removedFromDuplicate: number;
    duplicateCancelled: boolean;
    leftInDuplicate: number;
  }
>(functions, "mergeDuplicateRequests");

// Admin-only: join two trip requests that carry the same AWB. The documents the kept
// request is missing are copied from the other, and the duplicate AWB leaves it.
export async function mergeDuplicateRequests(keepRequestId: string, mergeRequestId: string) {
  return callWithFreshToken(mergeDuplicateRequestsFn, { keepRequestId, mergeRequestId });
}

const checkAwbInUseFn = httpsCallable<
  { awbNumbers: string[]; excludeRequestId?: string },
  { inUse: string[] }
>(functions, "checkAwbInUse");

// Which of these AWB numbers already sit on another (non-cancelled) trip
// request. excludeRequestId keeps a request's own AWBs from counting against it.
export async function checkAwbInUse(
  awbNumbers: string[],
  excludeRequestId?: string
): Promise<string[]> {
  const result = await callWithFreshToken(checkAwbInUseFn, { awbNumbers, excludeRequestId });
  return result.inUse;
}

const completeMyAwbLinesFn = httpsCallable<
  { requestId: string; tripLogId: string; awbIndexes: number[]; location?: Fix },
  { success: boolean }
>(functions, "completeMyAwbLines");

export async function completeMyAwbLines(
  requestId: string,
  tripLogId: string,
  awbIndexes: number[],
  location?: Fix
): Promise<void> {
  await callWithFreshToken(completeMyAwbLinesFn, { requestId, tripLogId, awbIndexes, location });
}

const updateMyLiveLocationFn = httpsCallable<
  { requestId: string; lat: number; lng: number },
  { success: boolean }
>(functions, "updateMyLiveLocation");

export async function updateMyLiveLocation(
  requestId: string,
  lat: number,
  lng: number
): Promise<void> {
  await callWithFreshToken(updateMyLiveLocationFn, { requestId, lat, lng });
}

export interface OpenJob {
  requestId: string;
  awbIndex: number;
  awbNumber: string;
  qtyPieces: number;
  type: string;
  kilograms: number;
  priority: string;
  hazmat: boolean;
  unNumber: string;
  hazmatClass: string;
  lengthIn: number | null;
  widthIn: number | null;
  heightIn: number | null;
  tripDate: string;
  pickupTime: string;
  from: string;
  to: string;
  notes: string;
  miles: number | null;
  driveMinutes: number | null;
  milesApproximate: boolean;
  destination: { lat: number; lng: number } | null;
  pay: PublicPayOffer;
}

const listOpenJobsFn = httpsCallable<
  { lat?: number; lng?: number } | undefined,
  { jobs: OpenJob[] }
>(functions, "listOpenJobs");

export async function listOpenJobs(origin?: { lat: number; lng: number }): Promise<OpenJob[]> {
  const result = await callWithFreshToken(listOpenJobsFn, origin);
  return result.jobs;
}

const acceptOpenAwbFn = httpsCallable<
  { requestId: string; awbIndex: number },
  { success: boolean }
>(functions, "acceptOpenAwb");

export async function acceptOpenAwb(requestId: string, awbIndex: number): Promise<void> {
  await callWithFreshToken(acceptOpenAwbFn, { requestId, awbIndex });
}

const acceptAssignedAwbFn = httpsCallable<
  { requestId: string; awbIndex: number },
  { success: boolean }
>(functions, "acceptAssignedAwb");

export async function acceptAssignedAwb(requestId: string, awbIndex: number): Promise<void> {
  await callWithFreshToken(acceptAssignedAwbFn, { requestId, awbIndex });
}

const declineAwbLineFn = httpsCallable<
  { requestId: string; awbIndex: number },
  { success: boolean }
>(functions, "declineAwbLine");

export async function declineAwbLine(requestId: string, awbIndex: number): Promise<void> {
  await callWithFreshToken(declineAwbLineFn, { requestId, awbIndex });
}

const markAwbPickedUpFn = httpsCallable<
  { requestId: string; awbIndexes: number[]; location?: Fix },
  { success: boolean }
>(functions, "markAwbPickedUp");

export async function markAwbPickedUp(requestId: string, awbIndexes: number[], location?: Fix): Promise<void> {
  await callWithFreshToken(markAwbPickedUpFn, { requestId, awbIndexes, location });
}

export interface TripProofGroup {
  tripLogId: string;
  awbNumbers: string[];
  proofFiles: { url: string; name: string; kind: "image" | "document" }[];
  signature: { url: string; name: string; kind: "image" | "document" } | null;
  signatureStrokes: number[][][];
}

const getTripRequestProofsFn = httpsCallable<
  { requestId: string },
  { proofs: TripProofGroup[] }
>(functions, "getTripRequestProofs");

export async function getTripRequestProofs(requestId: string): Promise<TripProofGroup[]> {
  const result = await callWithFreshToken(getTripRequestProofsFn, { requestId });
  return result.proofs;
}
