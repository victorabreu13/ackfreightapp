const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const {
  onDocumentCreated,
  onDocumentDeleted,
  onDocumentUpdated,
  onDocumentWritten,
} = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const { logger } = require("firebase-functions");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");
const crypto = require("crypto");
const {
  applyAcceptAssigned,
  applyAdminComplete,
  applyBoardAccept,
  applyComplete,
  applyDecline,
  applyPickup,
  applyRemoveLine,
  applyStart,
  awbKey,
  awbKeysFromRequest,
  driverStillOnTrip,
  driversGainingAwbLines,
  linesEnteringStatus,
  sameKeyList,
  tripAwbEntries,
  tripAwbKeys,
} = require("./awbLogic");
const { intakeAuthorized, rateLimitDecision, safeEqual, validateIntakePayload } = require("./intake");
const { matchCustomer, normalizeName, requestDocId, sniffFile, validateGuiasPayload } = require("./guiasIntake");
const { encodeSignatureStrokes, proofsForRequest } = require("./proofs");
const JSZip = require("jszip");
const { documentsForRequest, safeName, zipEntryNames } = require("./zipDocs");
const { mergeToPdf } = require("./mergeDocs");
const { diffTripDetails, validateTripDetails } = require("./tripEdit");
const { applyPatches, planMerge } = require("./mergeRequests");
const { cleanMessageText, messageTargets, previewText } = require("./messages");
const { MAX_TRAIL_POINTS, shouldRecordPoint, stampPoint, stampTransitions } = require("./trail");
const { quoteForRequest, uldCountForLines } = require("./quote");
const { planReassignCompleted, planReassignTripLog } = require("./reassignCompleted");
const { canAdd, cleanNewLines, defaultDriver, planAddLines, sameRequestDuplicates } = require("./addAwbs");
const { bulkRequestDoc, cleanBulkRequest } = require("./bulkRequest");
const AnthropicSdk = require("@anthropic-ai/sdk");
const awbExtract = require("./awbExtract");
const { cleanDetailChanges, planReopen, planTripLogFollow, planUpdateAwbDetails } = require("./awbDetails");
const { planCargoStatus, readyForPickupNotices, readyForPickupText, cargoFollowPatch } = require("./cargoStatus");
const { QB_LIMIT_BYTES, groupDocuments, normalizeSlots, packPdfParts, partFileName } = require("./pdfPack");
const { cleanAgreement, offerForDriver, publicOffer } = require("./driverPay");
const { estimateRoute, haversineMiles } = require("./routeEstimate");
const {
  lockCompletedPay,
  moveLockedPay,
  offerForLine,
  openLineIndexes,
  payDocId,
  syncAssignedSnapshots,
  writeSnapshot,
} = require("./payStore");
const {
  addTripUldKeys,
  commitTripIfUnique,
  findDuplicateUld,
  removeTripUldKeys,
} = require("./uldKeys");
const { runKopeSync } = require("./kopeSync");
const { BILLING_CLIENT_NAME, awbsForEndCustomer, SOURCE: KOPE_SOURCE } = require("./kopeFeed");

admin.initializeApp();

// Excluded from all automated notification emails on request — the account
// still keeps its admin role and access, it just stops getting cc'd here.
const EXCLUDED_NOTIFICATION_EMAILS = new Set(["victor.abreu13@gmail.com"]);
function isNotificationEmail(email) {
  return !!email && !EXCLUDED_NOTIFICATION_EMAILS.has(String(email).toLowerCase());
}

const GMAIL_USER = defineSecret("GMAIL_USER");
const GMAIL_APP_PASSWORD = defineSecret("GMAIL_APP_PASSWORD");
// Required before deploying websiteIntake. Wix calls the function with this
// value; it is not a client key. reCAPTCHA is optional via RECAPTCHA_SECRET
// on the function's environment (see README).
const INTAKE_SHARED_SECRET = defineSecret("INTAKE_SHARED_SECRET");
// Shared with ACK Guías (the air waybill app); it sends trip requests with this header.
const GUIAS_SHARED_SECRET = defineSecret("GUIAS_SHARED_SECRET");
// Reads AWB documents (pieces / weight) in the bulk upload. Without it the app just asks the person to type them.
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const GOOGLE_MAPS_ROUTES_API_KEY = defineSecret("GOOGLE_MAPS_ROUTES_API_KEY");
// Read-only key for Kope's inbound AWB feed. Set it before deploying functions
// (`firebase functions:secrets:set KOPE_FEED_API_KEY`). Never commit the value.
const KOPE_FEED_API_KEY = defineSecret("KOPE_FEED_API_KEY");

// Switch back to "sandbox" any time to test again — the sandbox secrets
// (QB_CLIENT_ID/QB_CLIENT_SECRET) are untouched and still live in Secret
// Manager, separate from the production ones below.
const QB_ENVIRONMENT = "production";
const QB_CLIENT_ID = defineSecret(
  QB_ENVIRONMENT === "production" ? "QB_PROD_CLIENT_ID" : "QB_CLIENT_ID"
);
const QB_CLIENT_SECRET = defineSecret(
  QB_ENVIRONMENT === "production" ? "QB_PROD_CLIENT_SECRET" : "QB_CLIENT_SECRET"
);
const QB_API_BASE =
  QB_ENVIRONMENT === "sandbox"
    ? "https://sandbox-quickbooks.api.intuit.com"
    : "https://quickbooks.api.intuit.com";
const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const QB_REDIRECT_URI =
  "https://us-central1-ack-freight.cloudfunctions.net/quickbooksOAuthCallback";

// Change this if the fleet operates in a different timezone. This controls
// both what "today" means for picking up trips, and when the job fires
// (11:59 PM in this timezone).
const TIME_ZONE = "America/New_York";

function todayDateString() {
  // en-CA locale formats as YYYY-MM-DD, matching the app's trip.date field.
  return new Date().toLocaleDateString("en-CA", { timeZone: TIME_ZONE });
}

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

function buildSummaryHtml(dateStr, trips) {
  if (trips.length === 0) {
    return `<p>No trips were logged on ${escapeHtml(dateStr)}.</p>`;
  }

  const byDriver = new Map();
  for (const trip of trips) {
    const key = trip.driverName || trip.driverEmail || "Unknown driver";
    if (!byDriver.has(key)) byDriver.set(key, []);
    byDriver.get(key).push(trip);
  }

  let html = `<h2>ACK Freight — Daily Trip Log for ${escapeHtml(dateStr)}</h2>`;
  html += `<p>${trips.length} trip(s) logged by ${byDriver.size} driver(s).</p>`;

  for (const [driverName, driverTrips] of byDriver) {
    driverTrips.sort((a, b) => (a.timeStart || "").localeCompare(b.timeStart || ""));
    html += `<h3>${escapeHtml(driverName)} (${driverTrips.length} trip${driverTrips.length === 1 ? "" : "s"})</h3>`;
    html +=
      '<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:13px;">';
    html +=
      "<tr style=\"background:#f0f0f0;\"><th>Time</th><th>Route</th><th>AWB / Doc #</th><th>QTY</th><th>Proof Files</th></tr>";
    for (const t of driverTrips) {
      const units = (t.unitTypes || []).map((type, i) => {
        const uld = t.uldNumbers && t.uldNumbers[i];
        return uld ? `${type} #${uld}` : type;
      });
      const qtyText = units.length ? `${t.qty}: ${units.join(", ")}` : "-";
      html += `<tr>
        <td>${escapeHtml(t.timeStart)} – ${escapeHtml(t.timeFinish)}</td>
        <td>${escapeHtml(t.from)} → ${escapeHtml(t.to)}</td>
        <td>${escapeHtml(t.awbNumber)}</td>
        <td>${escapeHtml(qtyText)}</td>
        <td>${(t.proofFiles || []).length}</td>
      </tr>`;
    }
    html += "</table>";
  }

  return html;
}

function buildTransporter() {
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: GMAIL_USER.value(),
      pass: GMAIL_APP_PASSWORD.value(),
    },
  });
}

function buildDeletionEmailHtml(trip, deletedBy) {
  const units = (trip.unitTypes || []).map((type, i) => {
    const uld = trip.uldNumbers && trip.uldNumbers[i];
    return uld ? `${type} #${uld}` : type;
  });
  return `
    <h2>ACK Freight — Trip Deleted</h2>
    <p><strong>${escapeHtml(deletedBy.name)}</strong> (${escapeHtml(deletedBy.role)}, ${escapeHtml(
    deletedBy.email
  )}) deleted a trip.</p>
    <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:13px;">
      <tr><th align="left">Driver</th><td>${escapeHtml(trip.driverName)} (${escapeHtml(trip.driverEmail)})</td></tr>
      <tr><th align="left">Date</th><td>${escapeHtml(trip.date)}</td></tr>
      <tr><th align="left">Time</th><td>${escapeHtml(trip.timeStart)} – ${escapeHtml(trip.timeFinish)}</td></tr>
      <tr><th align="left">Route</th><td>${escapeHtml(trip.from)} → ${escapeHtml(trip.to)}</td></tr>
      <tr><th align="left">AWB / Doc #</th><td>${escapeHtml(trip.awbNumber)}</td></tr>
      <tr><th align="left">QTY</th><td>${escapeHtml(units.join(", ") || "-")}</td></tr>
      <tr><th align="left">Deleted at</th><td>${escapeHtml(
        new Date().toLocaleString("en-US", { timeZone: TIME_ZONE })
      )}</td></tr>
    </table>
  `;
}

// Best-effort push via Expo's push API — no SDK dependency needed since
// Node 20 has a global fetch. Failures are logged, never thrown: a missing
// or stale push token should never block the email that goes out alongside it.
async function sendExpoPush(tokens, title, body, data, badge) {
  const validTokens = [...new Set((tokens || []).filter(Boolean))];
  if (validTokens.length === 0) {
    logger.info("sendExpoPush: no push tokens to send to, skipping.", { title });
    return;
  }
  try {
    const message = { title, body, data, sound: "default" };
    if (typeof badge === "number") message.badge = badge;
    const res = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(validTokens.map((to) => ({ to, ...message }))),
    });
    const responseBody = await res.text();
    logger.info("sendExpoPush: Expo push API response", {
      title,
      tokenCount: validTokens.length,
      status: res.status,
      responseBody,
    });
  } catch (err) {
    logger.error("Failed to send push notification:", err);
  }
}

function docLink(file, label) {
  if (!file || !file.url) return "";
  return `<a href="${file.url}">${escapeHtml(label)}</a>`;
}

function buildTripRequestEmailHtml(heading, intro, req, onlyDriverId) {
  const lines = onlyDriverId
    ? (req.awbLines || []).filter((l) => l.assignedDriverId === onlyDriverId)
    : req.awbLines || [];
  const awbRows = lines
    .map((l) => {
      const docs =
        [
          docLink(l.awbFile, "AWB doc"),
          docLink(l.loaFile, "Letter of Auth."),
          docLink(l.doFile, "Delivery Order"),
        ]
          .filter(Boolean)
          .join(" &middot; ") || "—";
      return `<tr>
        <td>${escapeHtml(l.awbNumber)}</td>
        <td>${escapeHtml(l.type)}</td>
        <td>${escapeHtml(String(l.qtyPieces))}</td>
        <td>${escapeHtml(String(l.kilograms))} kg</td>
        <td>${docs}</td>
      </tr>`;
    })
    .join("");

  const importFeeLinks =
    (req.importFeeFiles || [])
      .map((f, i) => docLink(f, `File ${i + 1}`))
      .filter(Boolean)
      .join(" &middot; ") || "None";

  return `
    <h2>${escapeHtml(heading)}</h2>
    <p>${intro}</p>
    <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:13px;">
      <tr><th align="left">Customer</th><td>${escapeHtml(req.customerName)} (${escapeHtml(req.customerEmail)})</td></tr>
      <tr><th align="left">Trip date</th><td>${escapeHtml(req.tripDate)}</td></tr>
      <tr><th align="left">Route</th><td>${escapeHtml(req.from)} → ${escapeHtml(req.to)}</td></tr>
      ${req.pickupTime ? `<tr><th align="left">Pick up time</th><td>${escapeHtml(req.pickupTime)}</td></tr>` : ""}
      <tr><th align="left">Person requesting</th><td>${escapeHtml(req.personRequesting)}</td></tr>
      <tr><th align="left">Assigned driver(s)</th><td>${escapeHtml(
        onlyDriverId
          ? [...new Set(lines.map((l) => l.assignedDriverName).filter(Boolean))].join(", ") || "Not assigned yet"
          : (req.assignedDriverNames || []).join(", ") || "Not assigned yet"
      )}</td></tr>
      <tr><th align="left">Import Fee / 1F</th><td>${importFeeLinks}</td></tr>
    </table>
    <h3>AWBs</h3>
    <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:13px;">
      <tr style="background:#f0f0f0;"><th>AWB #</th><th>Type</th><th>Pieces</th><th>Weight</th><th>Documents</th></tr>
      ${awbRows}
    </table>
  `;
}

async function sendDailySummary() {
  const db = admin.firestore();
  const dateStr = todayDateString();

  const tripsSnap = await db.collection("trips").where("date", "==", dateStr).get();
  const trips = tripsSnap.docs.map((d) => d.data());

  const adminsSnap = await db.collection("users").where("role", "==", "admin").get();
  const adminEmails = adminsSnap.docs.map((d) => d.data().email).filter(isNotificationEmail);

  if (adminEmails.length === 0) {
    logger.warn("No admin emails found in users collection; skipping send.");
    return;
  }

  const transporter = buildTransporter();

  await transporter.sendMail({
    from: `"ACK Freight" <${GMAIL_USER.value()}>`,
    to: adminEmails.join(","),
    subject: `ACK Freight — Daily Trip Log (${dateStr})`,
    html: buildSummaryHtml(dateStr, trips),
  });

  logger.info(`Sent daily summary for ${dateStr} to ${adminEmails.join(", ")} (${trips.length} trips).`);
}

// Duplicate AWB+ULD check. Reads claim documents only (tripUldKeys), never
// the trips collection, and does not return who already logged the number.
exports.checkDuplicateUld = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }

  const { awbNumber, uldNumbers } = request.data || {};
  if (!awbNumber || !Array.isArray(uldNumbers) || uldNumbers.length === 0) {
    throw new HttpsError(
      "invalid-argument",
      "awbNumber and uldNumbers are required."
    );
  }

  return findDuplicateUld(admin.firestore(), awbNumber, uldNumbers);
});

// Writes the trip and its ULD claims in one transaction. Direct client
// creates are still allowed by the security rules for already-shipped
// builds; those are indexed by onTripCreatedIndexUldKeys.
// One AWB, one trip log. Trip logs carry `awbKeys` (set on create, and by the
// trigger below for logs from older app builds) so "has this AWB been logged
// already" is one indexed query.
async function ensureTripAwbKeysBackfilled(db) {
  const marker = db.collection("config").doc("tripAwbKeysBackfill");
  if ((await marker.get()).exists) return;
  let last = null;
  for (;;) {
    let query = db.collection("trips").orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (last) query = query.startAfter(last);
    const snap = await query.get();
    if (snap.empty) break;
    const batch = db.batch();
    let writes = 0;
    for (const doc of snap.docs) {
      const keys = tripAwbKeys(doc.data());
      if (!sameKeyList(doc.data().awbKeys, keys)) {
        batch.update(doc.ref, { awbKeys: keys });
        writes++;
      }
    }
    if (writes > 0) await batch.commit();
    last = snap.docs[snap.docs.length - 1];
  }
  await marker.set({ doneAt: Date.now() });
}

// Returns the first AWB (as typed) of `trip` that another trip log already has.
async function findDuplicateTripAwb(db, trip) {
  await ensureTripAwbKeysBackfilled(db);
  for (const { key, label } of tripAwbEntries(trip)) {
    const snap = await db.collection("trips").where("awbKeys", "array-contains", key).limit(1).get();
    if (!snap.empty) return { label, id: snap.docs[0].id, data: snap.docs[0].data() };
  }
  return null;
}

// "Dee, 2026-10-14, Atlas -> Kope": which trip log already has the AWB.
function describeTrip(t) {
  return [t.driverName || "a driver", t.date || "an unknown date", (t.from || "?") + " -> " + (t.to || "?")].join(", ");
}

// Trip logs a driver saves when completing a trip request start with this note.
function isFromRequestNote(note) {
  return String(note || "").startsWith("From dispatch request");
}

exports.onTripIndexAwbKeys = onDocumentWritten("trips/{tripId}", async (event) => {
  const after = event.data?.after;
  if (!after?.exists) return;
  const data = after.data();
  const keys = tripAwbKeys(data);
  if (sameKeyList(data.awbKeys, keys)) return;
  await after.ref.update({ awbKeys: keys });
});

exports.submitTripLog = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }

  const input = (request.data && request.data.trip) || {};
  if (input.driverId !== request.auth.uid) {
    throw new HttpsError("permission-denied", "You can only log your own trips.");
  }
  if (!input.awbNumber || !Array.isArray(input.uldNumbers)) {
    throw new HttpsError("invalid-argument", "awbNumber and uldNumbers are required.");
  }

  const db = admin.firestore();
  const tripId = db.collection("trips").doc().id;
  const trip = {
    driverId: request.auth.uid,
    driverName: String(input.driverName || ""),
    driverEmail: String(input.driverEmail || request.auth.token.email || ""),
    date: String(input.date || ""),
    timeStart: String(input.timeStart || ""),
    timeFinish: String(input.timeFinish || ""),
    from: String(input.from || ""),
    to: String(input.to || ""),
    qty: Number(input.qty) || 0,
    unitTypes: Array.isArray(input.unitTypes) ? input.unitTypes : [],
    uldNumbers: input.uldNumbers.map((value) => String(value ?? "")),
    awbNumber: String(input.awbNumber),
    kilograms: Number(input.kilograms) || 0,
    ...(Number.isFinite(Number(input.uldCount)) && input.uldCount !== null
      ? { uldCount: Math.max(0, Math.round(Number(input.uldCount))) }
      : {}),
    notes: String(input.notes || ""),
    proofFiles: Array.isArray(input.proofFiles) ? input.proofFiles : [],
    signature: input.signature && input.signature.url ? input.signature : null,
    signatureStrokes: encodeSignatureStrokes(input.signatureStrokes),
    paid: false,
    createdAt: Date.now(),
  };

  const dup = await findDuplicateTripAwb(db, trip);
  if (dup) {
    // The same driver saving the same request's completion again (the first try
    // saved the log but never marked the AWB completed): hand back that log.
    if (dup.data.driverId === request.auth.uid && isFromRequestNote(dup.data.notes) && isFromRequestNote(trip.notes)) {
      return { id: dup.id };
    }
    throw new HttpsError(
      "already-exists",
      `AWB ${dup.label} duplicated — it's already logged on another trip (${describeTrip(dup.data)}).`
    );
  }
  trip.awbKeys = tripAwbKeys(trip);

  const result = await commitTripIfUnique(db, tripId, trip);
  if (result.duplicate) {
    throw new HttpsError(
      "already-exists",
      `ULD #${result.uldNumber} is already logged under this AWB.`
    );
  }
  return { id: result.id };
});

exports.onTripCreatedIndexUldKeys = onDocumentCreated(
  { document: "trips/{tripId}" },
  async (event) => {
    const trip = event.data?.data();
    if (!trip) return;
    await addTripUldKeys(admin.firestore(), event.params.tripId, trip);
  }
);

exports.onTripDeletedIndexUldKeys = onDocumentDeleted(
  { document: "trips/{tripId}" },
  async (event) => {
    const trip = event.data?.data();
    if (!trip) return;
    await removeTripUldKeys(admin.firestore(), event.params.tripId, trip);
  }
);

// One-time (re-runnable) index of trips that existed before tripUldKeys.
// Idempotent: each trip id is set on its claim documents again.
exports.backfillTripUldKeys = onCall(
  { invoker: "public", timeoutSeconds: 540 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be signed in.");
    }
    await requireAdmin(request.auth.uid);

    const db = admin.firestore();
    let last = null;
    let tripsIndexed = 0;
    for (;;) {
      let query = db.collection("trips").orderBy(admin.firestore.FieldPath.documentId()).limit(200);
      if (last) query = query.startAfter(last);
      const snap = await query.get();
      if (snap.empty) break;
      for (const doc of snap.docs) {
        await addTripUldKeys(db, doc.id, doc.data());
        tripsIndexed += 1;
      }
      last = snap.docs[snap.docs.length - 1];
      if (snap.size < 200) break;
    }
    return { tripsIndexed };
  }
);

// Trips are immutable via direct Firestore writes (see firestore.rules) — the
// only way to remove one is through this function, so every deletion is
// permission-checked, snapshotted to `deletedTrips` for an audit trail, and
// emailed to admins immediately.
exports.deleteTrip = onCall(
  { secrets: [GMAIL_USER, GMAIL_APP_PASSWORD], invoker: "public" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be signed in.");
    }

    const { tripId } = request.data || {};
    if (!tripId) {
      throw new HttpsError("invalid-argument", "tripId is required.");
    }

    const db = admin.firestore();
    const tripRef = db.collection("trips").doc(tripId);
    const tripSnap = await tripRef.get();
    if (!tripSnap.exists) {
      throw new HttpsError("not-found", "Trip not found.");
    }
    const trip = tripSnap.data();

    const callerSnap = await db.collection("users").doc(request.auth.uid).get();
    const callerProfile = callerSnap.exists ? callerSnap.data() : null;
    const isAdmin = callerProfile?.role === "admin";
    const isOwner = trip.driverId === request.auth.uid;

    if (!isAdmin && !isOwner) {
      throw new HttpsError(
        "permission-denied",
        "You can only delete your own trips."
      );
    }

    const deletedBy = {
      uid: request.auth.uid,
      name: callerProfile?.name || request.auth.token.email || "Unknown",
      email: callerProfile?.email || request.auth.token.email || "",
      role: callerProfile?.role || "driver",
    };

    await db.collection("deletedTrips").add({
      trip,
      tripId,
      deletedBy,
      deletedAt: Date.now(),
    });

    await tripRef.delete();

    try {
      const adminsSnap = await db.collection("users").where("role", "==", "admin").get();
      const adminEmails = adminsSnap.docs.map((d) => d.data().email).filter(isNotificationEmail);
      if (adminEmails.length > 0) {
        const transporter = buildTransporter();
        await transporter.sendMail({
          from: `"ACK Freight" <${GMAIL_USER.value()}>`,
          to: adminEmails.join(","),
          subject: `ACK Freight — Trip Deleted (${trip.awbNumber || "no AWB"})`,
          html: buildDeletionEmailHtml(trip, deletedBy),
        });
      }
    } catch (err) {
      logger.error("Failed to send trip-deletion email:", err);
    }

    return { success: true };
  }
);

// Fires the moment a customer (or admin, on their behalf) submits a trip
// request. Immediate, unlike sendDailyTripSummary which only covers trips
// already logged by end of day.
exports.onTripRequestCreated = onDocumentCreated(
  {
    document: "tripRequests/{requestId}",
    secrets: [GMAIL_USER, GMAIL_APP_PASSWORD, GOOGLE_MAPS_ROUTES_API_KEY],
  },
  async (event) => {
    const req = event.data?.data();
    if (!req) return;

    const db = admin.firestore();
    const adminsSnap = await db.collection("users").where("role", "==", "admin").get();
    const adminEmails = adminsSnap.docs.map((d) => d.data().email).filter(isNotificationEmail);
    const adminPushTokens = adminsSnap.docs.map((d) => d.data().pushToken).filter(Boolean);

    if (adminEmails.length > 0) {
      try {
        const transporter = buildTransporter();
        await transporter.sendMail({
          from: `"ACK Freight" <${GMAIL_USER.value()}>`,
          to: adminEmails.join(","),
          subject: `ACK Freight — New Trip Request (${req.customerName})`,
          html: buildTripRequestEmailHtml(
            "New Trip Request",
            `${escapeHtml(req.customerName)} submitted a new trip request.`,
            req
          ),
        });
      } catch (err) {
        logger.error("Failed to send new-trip-request email:", err);
      }
    }

    await sendExpoPush(
      adminPushTokens,
      "New Trip Request",
      `${req.customerName}: ${req.from} → ${req.to}`,
      { type: "tripRequestCreated", requestId: event.params.requestId }
    );

    // Phone-in orders can be assigned at create time. Price the request
    // first so the driver push can include their pay.
    const priced = await prepareRequestPricing(db, event.params.requestId, req);
    await syncAssignedSnapshots(db, event.params.requestId, [], priced);
    await notifyDriversOfNewAwbs(db, [], priced, event.params.requestId);
    await notifyOnDutyOfOpenJobs(db, priced, event.params.requestId, openLineIndexes(priced.awbLines));
  }
);

function mapsKey() {
  try {
    const value = GOOGLE_MAPS_ROUTES_API_KEY.value();
    return value && String(value).trim() ? String(value).trim() : "";
  } catch (err) {
    return "";
  }
}

async function prepareRequestPricing(db, requestId, req) {
  const userSnap = req && req.customerId ? await db.collection("users").doc(req.customerId).get() : null;
  const profile = userSnap && userSnap.exists ? userSnap.data() : null;
  const quote = quoteForRequest(profile, req.awbLines);
  let routeEstimate = null;
  try {
    routeEstimate = await estimateRoute(req.from, req.to, mapsKey());
  } catch (err) {
    logger.error("Route estimate failed:", err);
  }
  const patch = {
    quotedAmount: quote.quotedAmount,
    quoteStatus: quote.quoteStatus,
    quoteBasis: quote.quoteBasis,
    routeEstimate: routeEstimate || null,
  };
  await db.collection("tripRequests").doc(requestId).update(patch);
  return { ...req, ...patch };
}

function paySentence(pay) {
  if (pay && pay.status === "quoted" && typeof pay.amount === "number") {
    return `$${pay.amount.toFixed(2)}`;
  }
  return "Pay set by dispatch";
}

// Emails and pushes each driver who gained an AWB on this request. Scoped to
// that driver's lines. Used for creates that are already assigned and for
// later assignments, including a second AWB for a driver already on the job.
async function notifyDriversOfNewAwbs(db, beforeLines, after, requestId) {
  const driverIds = driversGainingAwbLines(beforeLines, after.awbLines || []);
  if (driverIds.length === 0) return;

  const driverDocs = await Promise.all(
    driverIds.map((id) => db.collection("users").doc(id).get())
  );

  for (const driverDoc of driverDocs) {
    const driver = driverDoc.data();
    if (!driver) continue;

    const gained = (after.awbLines || [])
      .map((line, index) => ({ line, index }))
      .filter(({ line, index }) => {
        if (line.assignedDriverId !== driverDoc.id) return false;
        const prev = (beforeLines || [])[index];
        return !prev || prev.assignedDriverId !== driverDoc.id;
      });
    const offers = [];
    for (const { line, index } of gained) {
      const { offer } = await offerForLine(db, driverDoc.id, after, line, requestId, index);
      offers.push(publicOffer(offer));
    }
    const quoted = offers.filter((offer) => offer.status === "quoted" && typeof offer.amount === "number");
    const payText =
      offers.length > 0 && quoted.length === offers.length
        ? `$${quoted.reduce((sum, offer) => sum + offer.amount, 0).toFixed(2)}`
        : "Pay set by dispatch";

    if (driver.email) {
      try {
        const transporter = buildTransporter();
        await transporter.sendMail({
          from: `"ACK Freight" <${GMAIL_USER.value()}>`,
          to: driver.email,
          subject: `ACK Freight — Trip Assigned to You (${after.tripDate})`,
          html: buildTripRequestEmailHtml(
            "Trip Assigned to You",
            `You've been assigned a new trip. You'll make ${payText}.`,
            after,
            driverDoc.id
          ),
        });
      } catch (err) {
        logger.error("Failed to send trip-assigned email:", err);
      }
    }

    // Each driver's app icon badge tracks their own count of assigned-but-
    // not-started AWB lines (not the trip's overall rollup status, which
    // may already show in_progress/completed because of another driver's
    // lines on the same request) — the push payload carries this number so
    // the badge is correct even if the app is closed when the push lands.
    const pushToken = driver.pushToken;
    if (!pushToken) continue;
    const assignedSnap = await db
      .collection("tripRequests")
      .where("assignedDriverIds", "array-contains", driverDoc.id)
      .get();
    const badge = assignedSnap.docs.filter((d) =>
      (d.data().awbLines || []).some(
        (l) => l.assignedDriverId === driverDoc.id && l.status === "assigned"
      )
    ).length;
    await sendExpoPush(
      [pushToken],
      "New trip assigned",
      `${payText} · ${after.from} → ${after.to} on ${after.tripDate}`,
      { type: "tripRequestAssigned", requestId },
      badge
    );
  }
}

async function notifyOnDutyOfOpenJobs(db, req, requestId, indexes) {
  if (!indexes || indexes.length === 0) return;
  const driversSnap = await db.collection("users").where("role", "==", "driver").get();
  const drivers = driversSnap.docs.filter((doc) => {
    const data = doc.data();
    return data.onDuty === true && data.active !== false && data.pushToken;
  });
  const lines = indexes
    .map((index) => ({ index, line: (req.awbLines || [])[index] }))
    .filter((entry) => entry.line && !entry.line.assignedDriverId);
  if (lines.length === 0) return;

  for (const driverDoc of drivers) {
    const offers = [];
    for (const { line, index } of lines) {
      const { offer } = await offerForLine(db, driverDoc.id, req, line, requestId, index);
      offers.push(publicOffer(offer));
    }
    const first = offers[0];
    const payText = paySentence(first);
    const when = req.pickupTime ? ` · pickup ${req.pickupTime}` : "";
    const body =
      lines.length === 1
        ? `${payText} · ${req.from} → ${req.to}${when}`
        : `${lines.length} open jobs. Next: ${payText} · ${req.from} → ${req.to}${when}`;
    await sendExpoPush([driverDoc.data().pushToken], "New job", body, { type: "openJob", requestId });
  }
}

// Fires when a driver gains an AWB, including another AWB for someone
// already assigned on the same request (assignedDriverIds would not change
// in that case).
exports.onTripRequestAssigned = onDocumentUpdated(
  { document: "tripRequests/{requestId}", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    await notifyDriversOfNewAwbs(
      admin.firestore(),
      before.awbLines || [],
      after,
      event.params.requestId
    );
  }
);

// When dispatch or the customer sets an AWB's cargo status to "ready for pick up", the driver
// assigned to that AWB gets a push. Saving the same status again, or any other status, tells nobody.
exports.onCargoReadyForPickup = onDocumentUpdated("tripRequests/{requestId}", async (event) => {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  const notices = readyForPickupNotices(before, after);
  if (notices.length === 0) return;
  const db = admin.firestore();
  for (const notice of notices) {
    try {
      const driver = (await db.collection("users").doc(notice.driverId).get()).data();
      if (!driver || driver.active === false || !driver.pushToken) continue;
      await sendExpoPush(
        [driver.pushToken],
        "Ready for pick up",
        readyForPickupText(after, notice.awbNumbers),
        { type: "cargoReadyForPickup", requestId: event.params.requestId }
      );
    } catch (err) {
      logger.error("Telling the driver the cargo is ready for pick up failed:", err);
    }
  }
});

// Snapshots driver pay when dispatch assigns a line, and tells on-duty
// drivers when a line lands on the board. Route miles are cached on the
// request. Pay documents are separate so customers never see them.
exports.onTripRequestDriverPay = onDocumentUpdated(
  {
    document: "tripRequests/{requestId}",
    secrets: [GMAIL_USER, GMAIL_APP_PASSWORD, GOOGLE_MAPS_ROUTES_API_KEY],
  },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    const db = admin.firestore();
    const requestId = event.params.requestId;
    let current = after;

    if (before.from !== after.from || before.to !== after.to) {
      try {
        const routeEstimate = await estimateRoute(after.from, after.to, mapsKey());
        await db.collection("tripRequests").doc(requestId).update({ routeEstimate: routeEstimate || null });
        current = { ...after, routeEstimate: routeEstimate || null };
      } catch (err) {
        logger.error("Route estimate failed:", err);
      }
    }

    await syncAssignedSnapshots(db, requestId, before.awbLines || [], current);

    const beforeOpen = new Set(openLineIndexes(before.awbLines));
    const newlyOpen = openLineIndexes(current.awbLines).filter((index) => !beforeOpen.has(index));
    if (newlyOpen.length > 0) {
      await notifyOnDutyOfOpenJobs(db, current, requestId, newlyOpen);
    }
  }
);

async function notifyCustomerProgress(db, req, title, body) {
  const tokens = [];
  if (req.customerId) {
    const customerSnap = await db.collection("users").doc(req.customerId).get();
    const token = customerSnap.exists ? customerSnap.data().pushToken : null;
    if (token) tokens.push(token);
  }
  if (req.customerEmail && isNotificationEmail(req.customerEmail)) {
    try {
      const transporter = buildTransporter();
      await transporter.sendMail({
        from: `"ACK Freight" <${GMAIL_USER.value()}>`,
        to: req.customerEmail,
        subject: `ACK Freight — ${title}`,
        html: buildTripRequestEmailHtml(title, body, req),
      });
    } catch (err) {
      logger.error(`Failed to email customer (${title}):`, err);
    }
  }
  await sendExpoPush(tokens, title, body, { type: "tripProgress" });
}

function awbList(lines) {
  return (lines || []).map((line) => line.awbNumber).filter(Boolean).join(", ");
}

// When a driver picks freight up, or a trip is completed, the AWB's cargo chip
// leaves "Ready for pick up". The write is skipped when the map already matches,
// so the update this causes does not loop.
exports.onTripRequestCargoFollow = onDocumentUpdated({ document: "tripRequests/{requestId}" }, async (event) => {
  const after = event.data?.after?.data();
  if (!after) return;
  const patch = cargoFollowPatch(after);
  const keys = Object.keys(patch);
  if (keys.length === 0) return;
  const update = {};
  for (const key of keys) update[`cargoStatus.${key}`] = patch[key];
  await admin.firestore().collection("tripRequests").doc(event.params.requestId).update(update);
});

// Rewrites cargo status on trips the driver already picked up or delivered.
// Safe to run more than once. The same patch is what the live trigger writes.
exports.backfillCargoStatuses = onCall({ invoker: "public", timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const db = admin.firestore();
  const snap = await db.collection("tripRequests").get();
  let updated = 0;
  let scanned = 0;
  for (const doc of snap.docs) {
    scanned += 1;
    const patch = cargoFollowPatch(doc.data());
    const keys = Object.keys(patch);
    if (keys.length === 0) continue;
    const update = {};
    for (const key of keys) update[`cargoStatus.${key}`] = patch[key];
    await doc.ref.update(update);
    updated += 1;
  }
  return { scanned, updated };
});

// Customer mail and push when a driver starts, picks up, or delivers.
// Delivery also still emails admins, matching the previous completed notice.
exports.onTripRequestStatusEmails = onDocumentUpdated(
  { document: "tripRequests/{requestId}", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;

    const db = admin.firestore();
    const started = linesEnteringStatus(before.awbLines, after.awbLines, "in_progress");
    const pickedUp = linesEnteringStatus(before.awbLines, after.awbLines, "picked_up");
    if (started.length > 0) {
      const which = awbList(started);
      await notifyCustomerProgress(
        db,
        after,
        "Driver started",
        which
          ? `Your driver started AWB ${which} (${after.from} → ${after.to}).`
          : `Your driver started the trip (${after.from} → ${after.to}).`
      );
    }
    if (pickedUp.length > 0) {
      const which = awbList(pickedUp);
      await notifyCustomerProgress(
        db,
        after,
        "Freight picked up",
        which
          ? `AWB ${which} has been picked up and is on the way to ${after.to}.`
          : `Your freight has been picked up and is on the way to ${after.to}.`
      );
    }

    // "invoiced" → "completed" is an admin undoing "Mark as invoiced", not a
    // newly finished trip, so it must not re-send the completion email.
    if (before.status === "completed" || before.status === "invoiced" || after.status !== "completed") return;

    const adminsSnap = await db.collection("users").where("role", "==", "admin").get();
    const recipients = adminsSnap.docs.map((d) => d.data().email).filter(isNotificationEmail);
    if (after.customerEmail && isNotificationEmail(after.customerEmail)) {
      recipients.push(after.customerEmail);
    }
    if (recipients.length > 0) {
      try {
        const transporter = buildTransporter();
        await transporter.sendMail({
          from: `"ACK Freight" <${GMAIL_USER.value()}>`,
          to: recipients.join(","),
          subject: `ACK Freight — Trip Completed (${after.tripDate})`,
          html: buildTripRequestEmailHtml(
            "Trip Completed",
            "This trip has been marked completed.",
            after
          ),
        });
      } catch (err) {
        logger.error("Failed to send trip-completed email:", err);
      }
    }
    await notifyCustomerProgress(
      db,
      { ...after, customerEmail: null },
      "Delivered",
      `Your trip from ${after.from} to ${after.to} has been delivered.`
    );
  }
);

// Admin-only: creates a real, login-capable customer account (e.g. for a
// phone-in order) without the admin ever seeing or setting the password —
// a random one is generated here, and the client follows up with Firebase
// Auth's own sendPasswordResetEmail so the customer sets their own.
exports.createCustomer = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }

  const db = admin.firestore();
  const callerSnap = await db.collection("users").doc(request.auth.uid).get();
  if (callerSnap.data()?.role !== "admin") {
    throw new HttpsError("permission-denied", "Admins only.");
  }

  const { name, email } = request.data || {};
  if (!name || !email) {
    throw new HttpsError("invalid-argument", "name and email are required.");
  }

  const userRecord = await admin.auth().createUser({
    email,
    password: crypto.randomBytes(18).toString("base64"),
    displayName: name,
  });

  await db.collection("users").doc(userRecord.uid).set({
    uid: userRecord.uid,
    email,
    name,
    role: "customer",
    createdAt: Date.now(),
  });

  return { uid: userRecord.uid };
});

async function driverProfileOrThrow(db, uid) {
  const snap = await db.collection("users").doc(uid).get();
  const profile = snap.exists ? snap.data() : null;
  if (!profile || profile.role !== "driver" || profile.active === false) {
    throw new HttpsError("permission-denied", "Only an active driver can do that.");
  }
  return profile;
}

function requireOnDuty(profile) {
  if (profile.onDuty !== true) {
    throw new HttpsError("failed-precondition", "Go on duty to see and accept open AWBs.");
  }
}

// Drivers no longer write to tripRequests directly (see firestore.rules).
// Accept, decline, start, pickup, and complete run in a transaction so two
// drivers cannot take the same open line.
exports.listOpenJobs = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const db = admin.firestore();
  const profile = await driverProfileOrThrow(db, request.auth.uid);
  requireOnDuty(profile);

  const statuses = ["submitted", "assigned", "in_progress"];
  const snaps = await Promise.all(
    statuses.map((status) => db.collection("tripRequests").where("status", "==", status).limit(40).get())
  );
  const jobs = [];
  for (const snap of snaps) {
    for (const doc of snap.docs) {
      const data = doc.data();
      const route = data.routeEstimate || {};
      for (let index = 0; index < (data.awbLines || []).length; index += 1) {
        const line = data.awbLines[index];
        if (line.assignedDriverId || line.status !== "submitted") continue;
        const { offer } = await offerForLine(db, request.auth.uid, data, line, doc.id, index);
        const pay = publicOffer(offer);
        jobs.push({
          requestId: doc.id,
          awbIndex: index,
          awbNumber: line.awbNumber || "",
          qtyPieces: line.qtyPieces || 0,
          type: line.type || "",
          kilograms: line.kilograms || 0,
          priority: line.priority || "Normal",
          hazmat: line.hazmat === true,
          unNumber: line.unNumber || "",
          hazmatClass: line.hazmatClass || "",
          lengthIn: line.lengthIn ?? null,
          widthIn: line.widthIn ?? null,
          heightIn: line.heightIn ?? null,
          tripDate: data.tripDate || "",
          pickupTime: data.pickupTime || "",
          from: data.from || "",
          to: data.to || "",
          notes: data.notes || "",
          miles: typeof route.miles === "number" ? route.miles : null,
          driveMinutes: typeof route.driveMinutes === "number" ? route.driveMinutes : null,
          milesApproximate: route.approximate === true,
          destination: route.destination || null,
          pay,
        });
      }
    }
  }
  const here = request.data || {};
  const origin =
    typeof here.lat === "number" && typeof here.lng === "number" ? { lat: here.lat, lng: here.lng } : null;
  jobs.sort((a, b) => {
    const time = `${a.tripDate} ${a.pickupTime}`.localeCompare(`${b.tripDate} ${b.pickupTime}`);
    if (time !== 0) return time;
    if (!origin) return a.awbNumber.localeCompare(b.awbNumber);
    const da = a.destination ? haversineMiles(origin, a.destination) : Number.MAX_SAFE_INTEGER;
    const db = b.destination ? haversineMiles(origin, b.destination) : Number.MAX_SAFE_INTEGER;
    return da - db;
  });
  return { jobs };
});

exports.acceptOpenAwb = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const { requestId, awbIndex } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex)) {
    throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
  }
  const db = admin.firestore();
  const profile = await driverProfileOrThrow(db, request.auth.uid);
  requireOnDuty(profile);
  const ref = db.collection("tripRequests").doc(requestId);
  const preview = await ref.get();
  if (!preview.exists) throw new HttpsError("not-found", "Trip request not found.");
  const previewLine = (preview.data().awbLines || [])[awbIndex];
  const { offer } = await offerForLine(db, request.auth.uid, preview.data(), previewLine, requestId, awbIndex);
  const priced = publicOffer(offer);
  if (priced.status !== "quoted") {
    throw new HttpsError(
      "failed-precondition",
      "Pay set by dispatch. You can't accept this job until dispatch sets the pay."
    );
  }

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const taken = applyBoardAccept(
      snap.data().awbLines || [],
      awbIndex,
      request.auth.uid,
      profile.name || "Driver",
      Date.now()
    );
    if (!taken.ok) {
      throw new HttpsError(
        "already-exists",
        taken.reason === "taken" ? "Another driver already took this AWB." : "That AWB is not on the board."
      );
    }
    tx.update(ref, {
      awbLines: taken.awbLines,
      status: taken.status,
      assignedDriverIds: taken.assignedDriverIds,
      assignedDriverNames: taken.assignedDriverNames,
      updatedAt: Date.now(),
    });
  });
  const accepted = await ref.get();
  const acceptedLine = (accepted.data().awbLines || [])[awbIndex];
  await writeSnapshot(db, requestId, awbIndex, request.auth.uid, accepted.data(), acceptedLine);
  return { success: true };
});

exports.acceptAssignedAwb = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const { requestId, awbIndex } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex)) {
    throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
  }
  const db = admin.firestore();
  await driverProfileOrThrow(db, request.auth.uid);
  const paySnap = await db.collection("awbPay").doc(payDocId(requestId, awbIndex)).get();
  const pay = paySnap.exists ? paySnap.data() : null;
  if (!pay || pay.driverId !== request.auth.uid || pay.status !== "quoted" || typeof pay.amount !== "number") {
    throw new HttpsError(
      "failed-precondition",
      "Pay set by dispatch. You can't accept this trip until dispatch sets the pay."
    );
  }
  const ref = db.collection("tripRequests").doc(requestId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const accepted = applyAcceptAssigned(snap.data().awbLines || [], awbIndex, request.auth.uid, Date.now());
    if (!accepted.changed) {
      throw new HttpsError("failed-precondition", "That AWB is not assigned to you waiting for acceptance.");
    }
    tx.update(ref, {
      awbLines: accepted.awbLines,
      status: accepted.status,
      assignedDriverIds: accepted.assignedDriverIds,
      assignedDriverNames: accepted.assignedDriverNames,
      updatedAt: Date.now(),
    });
  });
  return { success: true };
});

exports.declineAwbLine = onCall(
  { secrets: [GMAIL_USER, GMAIL_APP_PASSWORD], invoker: "public" },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    const { requestId, awbIndex } = request.data || {};
    if (!requestId || !Number.isInteger(awbIndex)) {
      throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
    }
    const db = admin.firestore();
    const profile = await driverProfileOrThrow(db, request.auth.uid);
    const ref = db.collection("tripRequests").doc(requestId);
    let declinedAwb = "";
    let requestData = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
      requestData = snap.data();
      const declined = applyDecline(requestData.awbLines || [], awbIndex, request.auth.uid);
      if (!declined.changed) {
        throw new HttpsError("failed-precondition", "You can only decline an AWB you have not started.");
      }
      declinedAwb = declined.awbNumber || "";
      tx.update(ref, {
        awbLines: declined.awbLines,
        status: declined.status,
        assignedDriverIds: declined.assignedDriverIds,
        assignedDriverNames: declined.assignedDriverNames,
        updatedAt: Date.now(),
      });
    });

    try {
      const adminsSnap = await db.collection("users").where("role", "==", "admin").get();
      const adminEmails = adminsSnap.docs.map((d) => d.data().email).filter(isNotificationEmail);
      const adminTokens = adminsSnap.docs.map((d) => d.data().pushToken).filter(Boolean);
      const who = profile.name || "A driver";
      const body = `${who} declined AWB ${declinedAwb || ""} on ${requestData.from} → ${requestData.to}. It is back on the board.`;
      if (adminEmails.length > 0) {
        const transporter = buildTransporter();
        await transporter.sendMail({
          from: `"ACK Freight" <${GMAIL_USER.value()}>`,
          to: adminEmails.join(","),
          subject: `ACK Freight — Driver declined AWB ${declinedAwb || ""}`,
          html: `<p>${escapeHtml(body)}</p>`,
        });
      }
      await sendExpoPush(adminTokens, "Driver declined an AWB", body, {
        type: "awbDeclined",
        requestId,
      });
    } catch (err) {
      logger.error("Failed to notify admins of decline:", err);
    }
    return { success: true };
  }
);

// ---------------------------------------------------------------------------
// One AWB, one trip. Every trip request carries `awbKeys` (normalized AWB
// numbers; empty once cancelled) kept up to date by the trigger below, so
// checking "is this AWB already on another trip" is a single indexed query.
// Customers can't read each other's requests, so the check runs server-side
// and only ever answers yes/no per AWB number.
// ---------------------------------------------------------------------------
exports.onTripRequestIndexAwbKeys = onDocumentWritten("tripRequests/{requestId}", async (event) => {
  const after = event.data?.after;
  if (!after?.exists) return;
  const data = after.data();
  const keys = awbKeysFromRequest(data);
  if (sameKeyList(data.awbKeys, keys)) return;
  await after.ref.update({ awbKeys: keys });
});

// Requests created before awbKeys existed get them once, the first time anyone
// runs the check after this deploys.
async function ensureAwbKeysBackfilled(db) {
  const marker = db.collection("config").doc("awbKeysBackfill");
  if ((await marker.get()).exists) return;
  let last = null;
  for (;;) {
    let query = db.collection("tripRequests").orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (last) query = query.startAfter(last);
    const snap = await query.get();
    if (snap.empty) break;
    const batch = db.batch();
    let writes = 0;
    for (const doc of snap.docs) {
      const keys = awbKeysFromRequest(doc.data());
      if (!sameKeyList(doc.data().awbKeys, keys)) {
        batch.update(doc.ref, { awbKeys: keys });
        writes++;
      }
    }
    if (writes > 0) await batch.commit();
    last = snap.docs[snap.docs.length - 1];
  }
  await marker.set({ doneAt: Date.now() });
}

exports.checkAwbInUse = onCall({ invoker: "public", timeoutSeconds: 180 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const { awbNumbers, excludeRequestId } = request.data || {};
  if (!Array.isArray(awbNumbers) || awbNumbers.length > 100) {
    throw new HttpsError("invalid-argument", "awbNumbers must be a list of at most 100 AWB numbers.");
  }
  const db = admin.firestore();
  await ensureAwbKeysBackfilled(db);

  const inUse = [];
  const seen = new Set();
  for (const raw of awbNumbers) {
    const key = awbKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const snap = await db.collection("tripRequests").where("awbKeys", "array-contains", key).get();
    const elsewhere = snap.docs.some(
      (doc) => doc.id !== excludeRequestId && doc.data().status !== "cancelled"
    );
    if (elsewhere) inUse.push(String(raw).trim());
  }
  return { inUse };
});

// "One AWB, one trip" for a list of AWB numbers: one message per AWB that is already on
// another (not cancelled) trip request or on a trip log. `exceptRequestId` is the request
// the AWBs are being added to.
async function awbsAlreadyUsed(db, awbNumbers, exceptRequestId) {
  await ensureAwbKeysBackfilled(db);
  const messages = [];
  for (const number of awbNumbers) {
    const key = awbKey(number);
    const snap = await db.collection("tripRequests").where("awbKeys", "array-contains", key).get();
    if (snap.docs.some((d) => d.id !== exceptRequestId && d.data().status !== "cancelled")) {
      messages.push(`AWB ${number} duplicated — it's already on another trip request.`);
      continue;
    }
    const dup = await findDuplicateTripAwb(db, { awbNumber: number });
    if (dup) {
      messages.push(`AWB ${dup.label} duplicated — it's already logged on another trip (${describeTrip(dup.data)}).`);
    }
  }
  return messages;
}

// Bulk upload: one new trip request with many AWBs (up to 100). The browser or phone
// uploads the documents to the customer's folder for this request first, then calls
// this; it is a function (not a direct write) because Firestore's rules cap a
// customer's own writes at 10 AWBs per request. Customers create for themselves,
// admins for any customer. Every AWB is checked against the "one AWB, one trip"
// rule first, and the whole list is refused with the list of duplicates if any.
exports.createBulkTripRequest = onCall({ invoker: "public", timeoutSeconds: 180 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const db = admin.firestore();
  const callerSnap = await db.collection("users").doc(request.auth.uid).get();
  const caller = callerSnap.data() || {};
  if (caller.role !== "admin" && caller.role !== "customer") {
    throw new HttpsError("permission-denied", "Only customers and admins create trip requests.");
  }
  const body = request.data || {};
  const customerId = caller.role === "admin" ? String(body.customerId || "") : request.auth.uid;
  if (!customerId) throw new HttpsError("invalid-argument", "customerId is required.");
  const customerSnap = caller.role === "admin" ? await db.collection("users").doc(customerId).get() : callerSnap;
  const customer = customerSnap.data();
  if (!customer || customer.role !== "customer") throw new HttpsError("failed-precondition", "That customer wasn't found.");

  const checked = cleanBulkRequest(body, { customerId, bucket: admin.storage().bucket().name });
  if (!checked.ok) throw new HttpsError("invalid-argument", checked.message);
  const value = checked.value;

  const ref = db.collection("tripRequests").doc(value.requestId);
  if ((await ref.get()).exists) return { id: value.requestId, created: false };

  const taken = await awbsAlreadyUsed(db, value.awbLines.map((l) => l.awbNumber), value.requestId);
  if (taken.length > 0) {
    throw new HttpsError(
      "failed-precondition",
      taken.length === 1
        ? taken[0]
        : `${taken.length} AWBs are already used. Remove them and send again:\n${taken.join("\n")}`
    );
  }

  try {
    await ref.create(
      bulkRequestDoc(value, { id: customerId, name: String(customer.name || ""), email: String(customer.email || "") }, Date.now())
    );
  } catch (err) {
    if (err && (err.code === 6 || /already exists/i.test(String(err.message)))) return { id: value.requestId, created: false };
    logger.error("createBulkTripRequest failed:", err);
    throw new HttpsError("internal", "Couldn't create the trip request.");
  }
  return { id: value.requestId, created: true };
});

// Reads one AWB document (PDF or image) with Claude and returns its number, total pieces
// and total weight in kilograms, to fill PCS and KG in the bulk upload. Customers and
// admins only, with a daily allowance per person. The answer is a suggestion: the app
// shows it for the person to check.
exports.extractAwbDetails = onCall(
  { invoker: "public", timeoutSeconds: 120, memory: "512MiB", secrets: [ANTHROPIC_API_KEY] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    const db = admin.firestore();
    const callerSnap = await db.collection("users").doc(request.auth.uid).get();
    const role = (callerSnap.data() || {}).role;
    if (role !== "admin" && role !== "customer") throw new HttpsError("permission-denied", "Not allowed.");

    const { contentBase64 } = request.data || {};
    if (typeof contentBase64 !== "string" || contentBase64.length < 100 || contentBase64.length > 8000000) {
      throw new HttpsError("invalid-argument", "The document is missing or too large to read (6 MB at most).");
    }
    const buffer = Buffer.from(contentBase64, "base64");
    const kind = sniffFile(buffer);
    if (!kind) throw new HttpsError("invalid-argument", "Only PDF, JPG and PNG documents can be read.");

    let key = "";
    try {
      key = ANTHROPIC_API_KEY.value() || "";
    } catch (err) {
      key = "";
    }
    if (!key.trim()) {
      throw new HttpsError("failed-precondition", "Reading AWBs automatically isn't set up yet. Type the pieces and kilograms.");
    }

    // The daily allowance is counted before the call, so a failing loop can't run past it either.
    const usageRef = db.collection("awbExtractUsage").doc(awbExtract.usageDocId(request.auth.uid, todayDateString()));
    const used = await db.runTransaction(async (tx) => {
      const snap = await tx.get(usageRef);
      const count = snap.exists ? Number(snap.data().count) || 0 : 0;
      if (count >= awbExtract.DAILY_LIMIT) return -1;
      tx.set(usageRef, { count: count + 1, uid: request.auth.uid, updatedAt: Date.now() });
      return count + 1;
    });
    if (used < 0) {
      throw new HttpsError("resource-exhausted", "The daily limit of documents read automatically was reached. Type the rest.");
    }

    const AnthropicClient = AnthropicSdk.default || AnthropicSdk;
    const client = new AnthropicClient({ apiKey: key.trim() });
    const source =
      kind === "pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: contentBase64 } }
        : { type: "image", source: { type: "base64", media_type: kind === "png" ? "image/png" : "image/jpeg", data: contentBase64 } };
    // Reading three numbers off a form doesn't need to think first, and thinking is most of the
    // wait: Sonnet 5.5 runs without it with "between_tools". If the API ever refuses that, it is
    // asked again the usual way.
    const ask = (fast) =>
      client.beta.messages.create({
        model: awbExtract.MODEL,
        max_tokens: fast ? 1024 : 4096,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        ...(fast ? { thinking: { type: "between_tools" } } : {}),
        output_config: { effort: "low", format: { type: "json_schema", schema: awbExtract.SCHEMA } },
        messages: [{ role: "user", content: [source, { type: "text", text: awbExtract.PROMPT }] }],
      });
    let response;
    try {
      try {
        response = await ask(true);
      } catch (err) {
        if (!(err && err.status === 400)) throw err;
        logger.warn("extractAwbDetails: thinking-off request refused, retrying:", err.message);
        response = await ask(false);
      }
    } catch (err) {
      logger.error("extractAwbDetails: Claude call failed:", err && err.status, err && err.message);
      throw new HttpsError("internal", "Couldn't read that document. Type the pieces and kilograms.");
    }
    if (response.stop_reason === "refusal") {
      throw new HttpsError("failed-precondition", "That document couldn't be read. Type the pieces and kilograms.");
    }
    const parsed = awbExtract.parseAnswer(response.content);
    if (!parsed) throw new HttpsError("internal", "Couldn't read that document. Type the pieces and kilograms.");
    return awbExtract.normalizeExtraction(parsed);
  }
);

// Dispatch fixes an AWB's pieces, kilograms or ULD type. Everything that was worked out
// from them follows: the quote, the driver's pay for an AWB still open, and the trip log of
// a completed AWB (by the difference, so a log that holds several AWBs stays right). A
// trip already paid out, or already invoiced, is refused. A completed AWB's pay record
// stays as it was locked; dispatch adjusts it by hand if needed.
exports.updateAwbDetails = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId, awbIndex } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex) || awbIndex < 0) {
    throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
  }
  const cleaned = cleanDetailChanges(request.data);
  if (!cleaned.ok) throw new HttpsError("invalid-argument", cleaned.message);
  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);

  let result;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    if (data.status === "cancelled") throw new HttpsError("failed-precondition", "This trip request is cancelled. Recover it first.");
    if (data.status === "invoiced") {
      throw new HttpsError("failed-precondition", "This trip was already invoiced. Mark it as not invoiced first, then change it.");
    }
    const plan = planUpdateAwbDetails(data.awbLines || [], awbIndex, cleaned.changes);
    if (!plan.ok) throw new HttpsError("failed-precondition", plan.message);

    let tripUpdate = null;
    const line = data.awbLines[awbIndex];
    if (line.status === "completed" && line.tripLogId) {
      const tripRef = db.collection("trips").doc(line.tripLogId);
      const tripSnap = await tx.get(tripRef);
      const follow = planTripLogFollow(tripSnap.exists ? tripSnap.data() : null, plan.kgDelta, plan.uldDelta);
      if (!follow.ok) throw new HttpsError("failed-precondition", follow.message);
      if (follow.update) tripUpdate = { ref: tripRef, body: follow.update };
    }
    tx.update(ref, { awbLines: plan.awbLines, updatedAt: Date.now() });
    if (tripUpdate) tx.update(tripUpdate.ref, tripUpdate.body);
    result = { plan, data, tripFollowed: !!tripUpdate };
  });

  // The quote and the driver's open pay follow (best effort: the change is already saved).
  const after = { ...result.data, awbLines: result.plan.awbLines };
  try {
    const customerSnap = after.customerId ? await db.collection("users").doc(after.customerId).get() : null;
    const quote = quoteForRequest(customerSnap && customerSnap.exists ? customerSnap.data() : null, after.awbLines);
    await ref.update({ quotedAmount: quote.quotedAmount, quoteStatus: quote.quoteStatus, quoteBasis: quote.quoteBasis });
    after.quotedAmount = quote.quotedAmount;
    after.quoteStatus = quote.quoteStatus;
    after.quoteBasis = quote.quoteBasis;
  } catch (err) {
    logger.error("Re-pricing after editing an AWB failed:", err);
  }
  let payLocked = false;
  const edited = result.plan.line;
  if (edited.assignedDriverId) {
    try {
      const payRef = db.collection("awbPay").doc(payDocId(requestId, awbIndex));
      const payDoc = await payRef.get();
      if (payDoc.exists && payDoc.data().locked === true) payLocked = true;
      else await writeSnapshot(db, requestId, awbIndex, edited.assignedDriverId, after, edited);
    } catch (err) {
      logger.error("Re-working the driver pay after editing an AWB failed:", err);
    }
  }
  return {
    success: true,
    line: { qtyPieces: edited.qtyPieces, kilograms: edited.kilograms, type: edited.type },
    tripLogUpdated: result.tripFollowed,
    payLocked,
  };
});

// Dispatch or the owning customer says where an AWB's cargo is (departed, in route,
// arrived, ready for pick up). An empty status clears it.
exports.setCargoStatus = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const { requestId, awbNumber, status } = request.data || {};
  if (typeof requestId !== "string" || !requestId || typeof awbNumber !== "string") {
    throw new HttpsError("invalid-argument", "requestId and awbNumber are required.");
  }
  const db = admin.firestore();
  const caller = (await db.collection("users").doc(request.auth.uid).get()).data() || {};
  const ref = db.collection("tripRequests").doc(requestId);
  const snap = await ref.get();
  const plan = planCargoStatus(snap.exists ? snap.data() : null, caller.role, request.auth.uid, awbNumber, status);
  if (!plan.ok) throw new HttpsError("failed-precondition", plan.message);
  const value = plan.status ? { status: plan.status, updatedAt: Date.now(), byName: caller.name || "" } : null;
  await ref.update({
    [`cargoStatus.${plan.key}`]: value || admin.firestore.FieldValue.delete(),
    updatedAt: Date.now(),
  });
  return { success: true, value };
});

// Brings a cancelled trip request back, with the status its AWBs have. Cancelling frees
// its AWB numbers, so it is refused if one of them is on another trip request now.
exports.reopenTripRequest = onCall({ invoker: "public", timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId } = request.data || {};
  if (!requestId) throw new HttpsError("invalid-argument", "requestId is required.");
  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);
  const pre = await ref.get();
  if (!pre.exists) throw new HttpsError("not-found", "Trip request not found.");
  if (pre.data().status !== "cancelled") throw new HttpsError("failed-precondition", "This trip request isn't cancelled.");

  await ensureAwbKeysBackfilled(db);
  const taken = [];
  for (const l of pre.data().awbLines || []) {
    const key = awbKey(l.awbNumber);
    if (!key) continue;
    const snap = await db.collection("tripRequests").where("awbKeys", "array-contains", key).get();
    if (snap.docs.some((d) => d.id !== requestId && d.data().status !== "cancelled")) taken.push(String(l.awbNumber));
  }
  if (taken.length > 0) {
    throw new HttpsError(
      "failed-precondition",
      `Can't recover it: AWB ${taken.join(", ")} ${taken.length === 1 ? "is" : "are"} now on another trip request.`
    );
  }

  let status = "";
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data();
    const plan = planReopen(data);
    if (!plan.ok) throw new HttpsError("failed-precondition", plan.message);
    status = plan.status;
    tx.update(ref, {
      status: plan.status,
      assignedDriverIds: plan.assignedDriverIds,
      assignedDriverNames: plan.assignedDriverNames,
      awbKeys: awbKeysFromRequest({ status: plan.status, awbLines: data.awbLines }),
      updatedAt: Date.now(),
    });
  });
  return { success: true, status };
});

// Adds AWBs to a trip request that was already submitted: dispatch any time, the
// owning customer until the trip is completed. New AWBs go to the request's one
// driver (dispatch can pick another or none); a customer's always do. The usual
// "one AWB, one trip" rule applies, the quote is worked out again, and the driver
// is notified by the same trigger as any assignment.
exports.addAwbLines = onCall(
  { invoker: "public", timeoutSeconds: 120, secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    const { requestId, awbLines: input } = request.data || {};
    if (!requestId) throw new HttpsError("invalid-argument", "requestId is required.");
    const db = admin.firestore();
    const callerSnap = await db.collection("users").doc(request.auth.uid).get();
    const caller = callerSnap.data() || {};
    const role = caller.role;
    const ref = db.collection("tripRequests").doc(requestId);

    const cleaned = cleanNewLines(input);
    if (!cleaned.ok) throw new HttpsError("invalid-argument", cleaned.message);

    const preSnap = await ref.get();
    if (!preSnap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const allowed = canAdd(preSnap.data(), role, request.auth.uid);
    if (!allowed.ok) throw new HttpsError("permission-denied", allowed.message);
    const same = sameRequestDuplicates(preSnap.data().awbLines, cleaned.lines);
    if (same.length > 0) {
      throw new HttpsError("failed-precondition", `AWB ${same.join(", ")} is already on this trip request.`);
    }

    // One AWB, one trip: not on another request, not on a trip log.
    const taken = await awbsAlreadyUsed(db, cleaned.lines.map((l) => l.awbNumber), requestId);
    if (taken.length > 0) throw new HttpsError("failed-precondition", taken.join("\n"));

    // Dispatch may pick the driver (or nobody); everyone else follows the request's driver.
    let chosen;
    const wantsChoice = role === "admin" && Object.prototype.hasOwnProperty.call(request.data, "driverId");
    if (wantsChoice && request.data.driverId) {
      const driverSnap = await db.collection("users").doc(String(request.data.driverId)).get();
      const profile = driverSnap.data();
      if (!profile || profile.role !== "driver") throw new HttpsError("failed-precondition", "That person isn't a driver.");
      chosen = { id: driverSnap.id, name: String(profile.name || "") };
    } else if (wantsChoice) {
      chosen = null;
    }

    let result;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
      const data = snap.data();
      const again = canAdd(data, role, request.auth.uid);
      if (!again.ok) throw new HttpsError("permission-denied", again.message);
      const driver = chosen !== undefined ? chosen : defaultDriver(data.awbLines);
      const plan = planAddLines(data.awbLines || [], cleaned.lines, driver);
      tx.update(ref, {
        awbLines: plan.awbLines,
        status: plan.status,
        assignedDriverIds: plan.assignedDriverIds,
        assignedDriverNames: plan.assignedDriverNames,
        awbKeys: awbKeysFromRequest({ status: plan.status, awbLines: plan.awbLines }),
        updatedAt: Date.now(),
      });
      result = { plan, data, driver };
    });

    // The quote follows the new AWBs (best effort; the request is already saved).
    const after = { ...result.data, awbLines: result.plan.awbLines };
    try {
      const customerSnap = after.customerId ? await db.collection("users").doc(after.customerId).get() : null;
      const quote = quoteForRequest(customerSnap && customerSnap.exists ? customerSnap.data() : null, after.awbLines);
      await ref.update({
        quotedAmount: quote.quotedAmount,
        quoteStatus: quote.quoteStatus,
        quoteBasis: quote.quoteBasis,
      });
    } catch (err) {
      logger.error("Re-pricing after adding AWBs failed:", err);
    }

    // A customer's change is told to dispatch.
    if (role === "customer") {
      try {
        const adminsSnap = await db.collection("users").where("role", "==", "admin").get();
        const numbers = cleaned.lines.map((l) => l.awbNumber).join(", ");
        const text = `${escapeHtml(after.customerName || "A customer")} added ${cleaned.lines.length === 1 ? "an AWB" : "AWBs"} (${escapeHtml(numbers)}) to a trip request.`;
        const emails = adminsSnap.docs.map((d) => d.data().email).filter(isNotificationEmail);
        if (emails.length > 0) {
          await buildTransporter().sendMail({
            from: `"ACK Freight" <${GMAIL_USER.value()}>`,
            to: emails.join(","),
            subject: `ACK Freight — AWB added (${after.customerName || "customer"})`,
            html: buildTripRequestEmailHtml("AWB added to a trip request", text, after),
          });
        }
        await sendExpoPush(
          adminsSnap.docs.map((d) => d.data().pushToken).filter(Boolean),
          "AWB added to a trip request",
          `${after.customerName || "A customer"}: ${numbers}`,
          { type: "tripRequestCreated", requestId }
        );
      } catch (err) {
        logger.error("Failed to tell dispatch about added AWBs:", err);
      }
    }

    return {
      success: true,
      added: cleaned.lines.length,
      driverName: result.driver ? result.driver.name : null,
    };
  }
);

// Admin takes an AWB off a trip request. Pay records are keyed by the line's
// position (`<requestId>_<index>`), so the ones after the removed line shift
// down with it.
exports.removeAwbLine = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId, awbIndex } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex) || awbIndex < 0) {
    throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
  }
  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    const lines = data.awbLines || [];
    const removed = applyRemoveLine(lines, awbIndex);
    if (!removed.ok) throw new HttpsError("failed-precondition", removed.message);

    const payRefs = [];
    for (const collection of ["awbPay", "awbPayOverrides"]) {
      for (let i = awbIndex; i < lines.length; i++) {
        payRefs.push({ collection, index: i, ref: db.collection(collection).doc(payDocId(requestId, i)) });
      }
    }
    const paySnaps = await Promise.all(payRefs.map((entry) => tx.get(entry.ref)));

    tx.update(ref, {
      awbLines: removed.awbLines,
      status: removed.status,
      assignedDriverIds: removed.assignedDriverIds,
      assignedDriverNames: removed.assignedDriverNames,
      awbKeys: awbKeysFromRequest({ status: removed.status, awbLines: removed.awbLines }),
      updatedAt: Date.now(),
    });
    // Delete first, then write the shifted copies, so a doc that is both
    // vacated and refilled ends up holding the shifted data.
    payRefs.forEach((entry, i) => {
      if (paySnaps[i].exists) tx.delete(entry.ref);
    });
    payRefs.forEach((entry, i) => {
      if (entry.index > awbIndex && paySnaps[i].exists) {
        tx.set(
          db.collection(entry.collection).doc(payDocId(requestId, entry.index - 1)),
          { ...paySnaps[i].data(), awbIndex: entry.index - 1 }
        );
      }
    });
  });

  return { success: true };
});

// Admin finishes AWBs on behalf of the driver (the driver never did). Each
// affected driver gets a trip log entry (so Drivers Log and payroll count it),
// written in the same transaction that completes the lines. ULD numbers aren't
// known to the admin, so they're left blank.
exports.adminCompleteAwbLines = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId, awbIndexes } = request.data || {};
  if (
    !requestId ||
    !Array.isArray(awbIndexes) ||
    awbIndexes.length === 0 ||
    !awbIndexes.every((i) => Number.isInteger(i) && i >= 0)
  ) {
    throw new HttpsError("invalid-argument", "requestId and a non-empty awbIndexes array are required.");
  }
  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);
  const adminSnap = await db.collection("users").doc(request.auth.uid).get();
  const adminName = String(adminSnap.data()?.name || request.auth.token.email || "an admin");

  // onDuplicate === "merge": an AWB already in a trip log is completed with that log.
  const mergeDuplicates = (request.data || {}).onDuplicate === "merge";
  const preSnap = await ref.get();
  if (!preSnap.exists) throw new HttpsError("not-found", "Trip request not found.");
  // AWBs whose driver already has an unlinked log for this request are completed
  // with that log instead of making a second one.
  const reuseByIndex = {};
  for (const i of new Set(awbIndexes)) {
    const line = (preSnap.data().awbLines || [])[i];
    const dup = line && line.awbNumber ? await findDuplicateTripAwb(db, { awbNumber: line.awbNumber }) : null;
    if (!dup) continue;
    if (
      mergeDuplicates ||
      (line.assignedDriverId && dup.data.driverId === line.assignedDriverId && isFromRequestNote(dup.data.notes))
    ) {
      reuseByIndex[i] = dup.id;
    } else {
      // details let the app ask the admin: merge with that entry, or delete it.
      throw new HttpsError(
        "failed-precondition",
        `AWB ${dup.label} duplicated — it's already logged on another trip (${describeTrip(dup.data)}).`,
        {
          kind: "duplicate-awb",
          awbIndex: i,
          awbNumber: dup.label,
          tripLogId: dup.id,
          driverName: dup.data.driverName || "",
          date: dup.data.date || "",
          from: dup.data.from || "",
          to: dup.data.to || "",
        }
      );
    }
  }

  let completedData;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    const lines = data.awbLines || [];
    const indexes = [...new Set(awbIndexes)];

    const driverIds = [
      ...new Set(indexes.map((i) => lines[i]?.assignedDriverId).filter(Boolean)),
    ];
    const driverSnaps = await Promise.all(driverIds.map((id) => tx.get(db.collection("users").doc(id))));
    const tripIdByDriver = {};
    driverIds.forEach((id) => {
      tripIdByDriver[id] = db.collection("trips").doc().id;
    });

    const done = applyAdminComplete(lines, indexes, tripIdByDriver);
    if (!done.ok) throw new HttpsError("failed-precondition", done.message);
    done.awbLines = done.awbLines.map((l, i) => (reuseByIndex[i] ? { ...l, tripLogId: reuseByIndex[i] } : l));

    driverIds.forEach((driverId, k) => {
      const picked = indexes
        .filter((i) => !reuseByIndex[i])
        .map((i) => lines[i])
        .filter((l) => l.assignedDriverId === driverId);
      if (picked.length === 0) return;
      const profile = driverSnaps[k].data() || {};
      const time = String(data.pickupTime || "00:00");
      tx.set(db.collection("trips").doc(tripIdByDriver[driverId]), {
        driverId,
        driverName: String(profile.name || picked[0].assignedDriverName || ""),
        driverEmail: String(profile.email || ""),
        date: String(data.tripDate || ""),
        timeStart: time,
        timeFinish: time,
        from: String(data.from || ""),
        to: String(data.to || ""),
        qty: picked.length,
        unitTypes: picked.map((l) => l.type),
        uldNumbers: picked.map(() => ""),
        awbNumber: picked.map((l) => String(l.awbNumber)).join(","),
        awbKeys: tripAwbKeys({ awbNumber: picked.map((l) => String(l.awbNumber)).join(",") }),
        kilograms: picked.reduce((sum, l) => sum + (Number(l.kilograms) || 0), 0),
        uldCount: uldCountForLines(picked),
        notes: `From dispatch request for ${data.customerName || "customer"}. Marked completed by ${adminName} on behalf of the driver.`,
        proofFiles: [],
        signature: null,
        signatureStrokes: [],
        paid: false,
        completedByAdmin: { uid: request.auth.uid, name: adminName },
        createdAt: Date.now(),
      });
    });

    const updates = {
      awbLines: done.awbLines,
      status: done.status,
      assignedDriverIds: done.assignedDriverIds,
      assignedDriverNames: done.assignedDriverNames,
      updatedAt: Date.now(),
    };
    // Drop a driver's live pin once none of their lines are still on the road.
    driverIds.forEach((driverId) => {
      if (!driverStillOnTrip(done.awbLines, driverId)) {
        updates[`driverLocations.${driverId}`] = admin.firestore.FieldValue.delete();
      }
    });
    tx.update(ref, updates);
    completedData = { ...data, awbLines: done.awbLines };
  });

  await lockCompletedPay(db, requestId, [...new Set(awbIndexes)], completedData);
  return { success: true };
});

// Admin changes the driver of an AWB that is already completed. The trip log (the
// driver's trip) and the pay record move to the new driver, so Payroll and the trip
// counts follow. Every AWB on this request that shares that trip log moves with it.
// A trip already paid out is refused: mark it unpaid in Payroll first.
exports.reassignCompletedAwb = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId, awbIndex, driverId } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex) || awbIndex < 0 || !driverId) {
    throw new HttpsError("invalid-argument", "requestId, awbIndex and driverId are required.");
  }
  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);
  const adminSnap = await db.collection("users").doc(request.auth.uid).get();
  const adminName = String(adminSnap.data()?.name || request.auth.token.email || "an admin");
  const driverSnap = await db.collection("users").doc(String(driverId)).get();
  const profile = driverSnap.data();
  if (!profile || profile.role !== "driver") throw new HttpsError("failed-precondition", "That person isn't a driver.");
  const newDriver = { id: driverSnap.id, name: String(profile.name || ""), email: String(profile.email || "") };

  let result;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    const plan = planReassignCompleted(data.awbLines || [], awbIndex, newDriver.id, newDriver.name);
    if (!plan.ok) throw new HttpsError("failed-precondition", plan.message);

    let tripUpdate = null;
    if (plan.tripLogId) {
      const tripRef = db.collection("trips").doc(plan.tripLogId);
      const tripSnap = await tx.get(tripRef);
      const tripPlan = planReassignTripLog(tripSnap.exists ? tripSnap.data() : null, newDriver);
      if (!tripPlan.ok) throw new HttpsError("failed-precondition", tripPlan.message);
      if (tripPlan.update) {
        tripUpdate = {
          ref: tripRef,
          body: {
            ...tripPlan.update,
            driverChanges: admin.firestore.FieldValue.arrayUnion({
              at: Date.now(),
              by: adminName,
              from: plan.fromDriverName,
              to: newDriver.name,
            }),
          },
        };
      }
    }

    const updates = {
      awbLines: plan.awbLines,
      assignedDriverIds: plan.assignedDriverIds,
      assignedDriverNames: plan.assignedDriverNames,
      updatedAt: Date.now(),
    };
    // The old driver's pin can't be on the map for a completed trip, but clear it if it is.
    if (plan.fromDriverId && !driverStillOnTrip(plan.awbLines, plan.fromDriverId)) {
      updates[`driverLocations.${plan.fromDriverId}`] = admin.firestore.FieldValue.delete();
    }
    tx.update(ref, updates);
    if (tripUpdate) tx.update(tripUpdate.ref, tripUpdate.body);
    result = { plan, data };
  });

  const adjustmentsCleared = await moveLockedPay(
    db,
    requestId,
    result.plan.indexes,
    { ...result.data, awbLines: result.plan.awbLines },
    newDriver.id
  );
  return {
    success: true,
    movedIndexes: result.plan.indexes,
    driverId: newDriver.id,
    driverName: newDriver.name,
    adjustmentsCleared,
  };
});

// Attach or replace an AWB's document (AWB, Letter of Authorization, Delivery
// Order) after the request was submitted. The customer's own form locks once a
// trip is on the road, so this covers admins and the owning customer at any
// stage short of cancelled. The file must already be in this request's folder
// in Storage, so nobody can point a line at an arbitrary URL.
const DOC_FIELDS = { awb: "awbFile", loa: "loaFile", do: "doFile" };

exports.updateAwbDocument = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const { requestId, awbIndex, slot, file } = request.data || {};
  const isFee = slot === "fee";
  const field = DOC_FIELDS[slot];
  if (!requestId || !Number.isInteger(awbIndex) || awbIndex < 0 || (!field && !isFee)) {
    throw new HttpsError("invalid-argument", "requestId, awbIndex and a valid slot are required.");
  }
  const url = file && typeof file.url === "string" ? file.url : "";
  const name = file && typeof file.name === "string" ? file.name.slice(0, 200) : "";
  if (!url || !name) throw new HttpsError("invalid-argument", "A file with a url and name is required.");

  const db = admin.firestore();
  const callerSnap = await db.collection("users").doc(request.auth.uid).get();
  const isAdminCaller = callerSnap.data()?.role === "admin";
  const ref = db.collection("tripRequests").doc(requestId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    if (!isAdminCaller && data.customerId !== request.auth.uid) {
      throw new HttpsError("permission-denied", "You can only change documents on your own trip requests.");
    }
    if (!isAdminCaller && data.status === "cancelled") {
      throw new HttpsError("failed-precondition", "This trip request was cancelled.");
    }
    const folder = "tripRequestDocs%2F" + data.customerId + "%2F" + requestId + "%2F";
    if (!url.startsWith("https://firebasestorage.googleapis.com/") || !url.includes(folder)) {
      throw new HttpsError("invalid-argument", "That file isn't stored with this trip request.");
    }
    if (isFee) {
      // awbIndex is the file number: an existing one is replaced, the next free number adds a file.
      const files = data.importFeeFiles || [];
      if (awbIndex > files.length) throw new HttpsError("not-found", "That import fee file isn't on this trip request.");
      const importFeeFiles =
        awbIndex === files.length ? [...files, { url, name }] : files.map((f, i) => (i === awbIndex ? { url, name } : f));
      tx.update(ref, { importFeeFiles, updatedAt: Date.now() });
      return;
    }
    const lines = data.awbLines || [];
    if (!lines[awbIndex]) throw new HttpsError("not-found", "That AWB isn't on this trip request.");
    const awbLines = lines.map((line, i) => (i === awbIndex ? { ...line, [field]: { url, name } } : line));
    tx.update(ref, { awbLines, updatedAt: Date.now() });
  });

  return { success: true };
});

// Download a trip request's documents as one zip: every document, or only the
// ones picked. Allowed for the same people who can read them in Storage: admins,
// the owning customer, and the assigned drivers.
exports.zipRequestDocuments = onCall(
  { invoker: "public", memory: "1GiB", timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    const { requestId, items } = request.data || {};
    if (!requestId) throw new HttpsError("invalid-argument", "requestId is required.");

    const db = admin.firestore();
    const snap = await db.collection("tripRequests").doc(requestId).get();
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    const callerSnap = await db.collection("users").doc(request.auth.uid).get();
    const allowed =
      callerSnap.data()?.role === "admin" ||
      data.customerId === request.auth.uid ||
      (data.assignedDriverIds || []).includes(request.auth.uid);
    if (!allowed) throw new HttpsError("permission-denied", "You can't download this request's documents.");

    const docs = documentsForRequest(data, requestId, items);
    if (docs.length === 0) throw new HttpsError("failed-precondition", "There are no documents to download.");
    if (docs.length > 60) throw new HttpsError("invalid-argument", "Select at most 60 documents at a time.");

    const bucket = admin.storage().bucket(docs[0].bucket);
    const names = zipEntryNames(docs);
    const zip = new JSZip();
    for (let i = 0; i < docs.length; i++) {
      const [buffer] = await bucket.file(docs[i].path).download();
      zip.file(names[i], buffer);
    }
    const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    if (out.length > 60 * 1024 * 1024) {
      throw new HttpsError("resource-exhausted", "These documents are too large for one zip. Select fewer.");
    }

    // Old zips in this request's folder are not needed again; clear them best-effort.
    const zipFolder = `tripRequestDocs/${data.customerId}/${requestId}/zips/`;
    try {
      const [old] = await bucket.getFiles({ prefix: zipFolder });
      await Promise.all(
        old
          .filter((f) => Date.now() - new Date(f.metadata.timeCreated).getTime() > 24 * 3600 * 1000)
          .map((f) => f.delete().catch(() => {}))
      );
    } catch (err) {
      logger.warn("zip cleanup failed:", err);
    }

    const token = crypto.randomUUID();
    const label = safeName(docs.length === 1 ? docs[0].awbNumber : data.customerName || "documents");
    const zipPath = zipFolder + Date.now() + "-documents.zip";
    await bucket.file(zipPath).save(out, {
      metadata: {
        contentType: "application/zip",
        contentDisposition: `attachment; filename="${label}-documents.zip"`,
        metadata: { firebaseStorageDownloadTokens: token },
      },
    });
    const url =
      "https://firebasestorage.googleapis.com/v0/b/" +
      bucket.name +
      "/o/" +
      encodeURIComponent(zipPath) +
      "?alt=media&token=" +
      token;
    return { url, count: docs.length };
  }
);

// Admin emails every document of a trip request to the airline counter as one
// zip (subject "Pick up request documents"). Replies go to the admin, and each
// send is recorded on the request.
exports.sendDocumentsToCounter = onCall(
  { invoker: "public", memory: "1GiB", timeoutSeconds: 120, secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    await requireAdmin(request.auth.uid);
    const { requestId, email, items } = request.data || {};
    const to = String(email || "").trim();
    if (!requestId) throw new HttpsError("invalid-argument", "requestId is required.");
    if (to.length > 200 || !/^[^ @]+@[^ @]+[.][^ @]+$/.test(to)) {
      throw new HttpsError("invalid-argument", "Enter a valid email address.");
    }

    const db = admin.firestore();
    const ref = db.collection("tripRequests").doc(requestId);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    const adminSnap = await db.collection("users").doc(request.auth.uid).get();
    const adminProfile = adminSnap.data() || {};

    const docs = documentsForRequest(data, requestId, items);
    if (docs.length === 0) throw new HttpsError("failed-precondition", "There are no documents to send.");
    if (docs.length > 60) throw new HttpsError("invalid-argument", "Too many documents to send in one email.");

    const bucket = admin.storage().bucket(docs[0].bucket);
    const names = zipEntryNames(docs);
    const zip = new JSZip();
    for (let i = 0; i < docs.length; i++) {
      const [buffer] = await bucket.file(docs[i].path).download();
      zip.file(names[i], buffer);
    }
    const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    if (out.length > 20 * 1024 * 1024) {
      throw new HttpsError(
        "resource-exhausted",
        "The documents are over 20 MB, too large to email. Use Download all and share the file another way."
      );
    }

    const awbRows = (data.awbLines || [])
      .map(
        (l) =>
          `<li>${escapeHtml(l.awbNumber)} — ${escapeHtml(l.type)} · ${Number(l.qtyPieces) || 0} pcs · ${Number(l.kilograms) || 0} kg</li>`
      )
      .join("");
    const html =
      "<p>Hello,</p>" +
      "<p>Attached are the documents for the following pick up.</p>" +
      "<p><b>Customer:</b> " + escapeHtml(data.customerName) + "<br/>" +
      "<b>Pick up:</b> " + escapeHtml(data.from) + " → " + escapeHtml(data.to) + "<br/>" +
      "<b>Date:</b> " + escapeHtml(data.tripDate) + (data.pickupTime ? " at " + escapeHtml(data.pickupTime) : "") + "</p>" +
      "<p><b>AWBs</b></p><ul>" + awbRows + "</ul>" +
      (docs.some((d) => d.slot === "fee") ? "<p>Includes the import fee (1F) documents.</p>" : "") +
      "<p>Thank you,<br/>" + escapeHtml(adminProfile.name || "ACK Freight") + "<br/>ACK Freight</p>";

    const transporter = buildTransporter();
    await transporter.sendMail({
      from: `"ACK Freight" <${GMAIL_USER.value()}>`,
      to,
      replyTo: adminProfile.email || request.auth.token.email || undefined,
      subject: "Pick up request documents",
      html,
      attachments: [
        { filename: safeName(data.customerName || "documents") + "-documents.zip", content: out, contentType: "application/zip" },
      ],
    });

    await ref.update({
      counterSends: admin.firestore.FieldValue.arrayUnion({
        email: to,
        sentAt: Date.now(),
        sentBy: String(adminProfile.name || request.auth.token.email || "admin"),
        documents: docs.length,
      }),
    });
    return { success: true, documents: docs.length };
  }
);

// Admin: all of a trip's documents (or the picked ones) merged into one PDF, so
// they print in a single job. PDFs keep their pages; photos get a page each.
exports.mergeRequestDocuments = onCall(
  { invoker: "public", memory: "1GiB", timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    const { requestId, items } = request.data || {};
    if (!requestId) throw new HttpsError("invalid-argument", "requestId is required.");

    const db = admin.firestore();
    const snap = await db.collection("tripRequests").doc(requestId).get();
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    // Same people who can download a request's documents can print them.
    const callerSnap = await db.collection("users").doc(request.auth.uid).get();
    const allowed =
      callerSnap.data()?.role === "admin" ||
      data.customerId === request.auth.uid ||
      (data.assignedDriverIds || []).includes(request.auth.uid);
    if (!allowed) throw new HttpsError("permission-denied", "You can't print this request's documents.");

    const docs = documentsForRequest(data, requestId, items);
    if (docs.length === 0) throw new HttpsError("failed-precondition", "There are no documents to print.");
    if (docs.length > 60) throw new HttpsError("invalid-argument", "Select at most 60 documents at a time.");

    const bucket = admin.storage().bucket(docs[0].bucket);
    const buffers = [];
    for (const d of docs) {
      const [buffer] = await bucket.file(d.path).download();
      buffers.push(buffer);
    }
    const merged = await mergeToPdf(buffers);
    if (merged.pages === 0) {
      throw new HttpsError(
        "failed-precondition",
        "None of these files can be printed from here (only PDF, JPG and PNG). Use Download instead."
      );
    }
    if (merged.bytes.length > 60 * 1024 * 1024) {
      throw new HttpsError("resource-exhausted", "These documents are too large to print at once. Select fewer.");
    }

    const folder = `tripRequestDocs/${data.customerId}/${requestId}/zips/`;
    try {
      const [old] = await bucket.getFiles({ prefix: folder });
      await Promise.all(
        old
          .filter((f) => Date.now() - new Date(f.metadata.timeCreated).getTime() > 24 * 3600 * 1000)
          .map((f) => f.delete().catch(() => {}))
      );
    } catch (err) {
      logger.warn("merged pdf cleanup failed:", err);
    }

    const token = crypto.randomUUID();
    const path = folder + Date.now() + "-print.pdf";
    await bucket.file(path).save(Buffer.from(merged.bytes), {
      metadata: {
        contentType: "application/pdf",
        contentDisposition: 'inline; filename="documents-to-print.pdf"',
        metadata: { firebaseStorageDownloadTokens: token },
      },
    });
    const url =
      "https://firebasestorage.googleapis.com/v0/b/" +
      bucket.name +
      "/o/" +
      encodeURIComponent(path) +
      "?alt=media&token=" +
      token;
    return { url, pages: merged.pages, skipped: merged.skipped, documents: docs.length };
  }
);

function canReadRequestDocs(caller, data, uid) {
  return caller?.role === "admin" || data.customerId === uid || (data.assignedDriverIds || []).includes(uid);
}

async function loadDownloadRequests(db, { requestIds, quickbooksInvoiceId, quickbooksInvoiceNumber }, caller, uid) {
  const ids = Array.isArray(requestIds) ? requestIds.filter((id) => typeof id === "string" && id) : [];
  if (ids.length === 0 && (quickbooksInvoiceId || quickbooksInvoiceNumber)) {
    if (caller?.role !== "admin") throw new HttpsError("permission-denied", "Only dispatch can download an invoice's documents.");
    const number = String(quickbooksInvoiceNumber || "").trim();
    const invoiceId = String(quickbooksInvoiceId || "").trim();
    if (!number && !invoiceId) throw new HttpsError("invalid-argument", "Enter the invoice.");
    let snap = number
      ? await db.collection("tripRequests").where("quickbooksInvoiceNumber", "==", number).get()
      : await db.collection("tripRequests").where("quickbooksInvoiceId", "==", invoiceId).get();
    if (snap.empty && number && invoiceId) {
      snap = await db.collection("tripRequests").where("quickbooksInvoiceId", "==", invoiceId).get();
    }
    const rows = snap.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
    rows.sort((a, b) => String(a.data.tripDate || "").localeCompare(String(b.data.tripDate || "")) || (a.data.submittedAt || 0) - (b.data.submittedAt || 0));
    if (rows.length === 0) throw new HttpsError("not-found", "No trip is tied to that invoice.");
    return rows;
  }
  if (ids.length === 0) throw new HttpsError("invalid-argument", "Pick at least one trip.");
  if (ids.length > 40) throw new HttpsError("invalid-argument", "Select at most 40 trips at a time.");
  const rows = [];
  for (const id of ids) {
    const snap = await db.collection("tripRequests").doc(id).get();
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const data = snap.data();
    if (!canReadRequestDocs(caller, data, uid)) {
      throw new HttpsError("permission-denied", "You can't download this request's documents.");
    }
    rows.push({ id, data });
  }
  return rows;
}

// One PDF of the chosen trips' documents, in trip order, with each AWB's files
// together. Over 20 MB it is compressed, then split into parts under that limit.
exports.downloadMergedTripDocuments = onCall(
  { invoker: "public", memory: "1GiB", timeoutSeconds: 180 },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    const { requestIds, slots, itemsByRequest, quickbooksInvoiceId, quickbooksInvoiceNumber } = request.data || {};
    const db = admin.firestore();
    const caller = (await db.collection("users").doc(request.auth.uid).get()).data() || {};
    const rows = await loadDownloadRequests(
      db,
      { requestIds, quickbooksInvoiceId, quickbooksInvoiceNumber },
      caller,
      request.auth.uid
    );
    const wanted = normalizeSlots(slots);
    const docs = [];
    for (const row of rows) {
      const items = itemsByRequest && Array.isArray(itemsByRequest[row.id]) ? itemsByRequest[row.id] : null;
      for (const doc of documentsForRequest(row.data, row.id, items)) {
        if (!wanted.includes(doc.slot)) continue;
        docs.push({
          ...doc,
          requestId: row.id,
          groupKey: doc.slot === "fee" ? `${row.id}:fee:${doc.awbIndex}` : `${row.id}:${doc.awbIndex}`,
        });
      }
    }
    if (docs.length === 0) throw new HttpsError("failed-precondition", "There are no documents to download.");
    if (docs.length > 200) throw new HttpsError("invalid-argument", "Select at most 200 documents at a time.");

    const bucket = admin.storage().bucket(docs[0].bucket);
    for (const doc of docs) {
      const [buffer] = await bucket.file(doc.path).download();
      doc.bytes = buffer;
    }
    const packed = await packPdfParts(groupDocuments(docs), { limit: QB_LIMIT_BYTES });
    if (packed.pages === 0) {
      throw new HttpsError(
        "failed-precondition",
        "None of these files can go into the PDF (only PDF, JPG and PNG). Use Download for the originals."
      );
    }

    const folder =
      rows.length === 1
        ? `tripRequestDocs/${rows[0].data.customerId}/${rows[0].id}/zips/`
        : `tripDocumentPacks/${request.auth.uid}/`;
    const label = safeName(
      rows.length === 1 ? rows[0].data.customerName || rows[0].data.awbLines?.[0]?.awbNumber || "documents" : "trips"
    );
    const stamp = Date.now();
    let bytes;
    let fileName;
    let contentType;
    if (packed.parts.length === 1) {
      bytes = packed.parts[0];
      fileName = partFileName(label, 0, 1);
      contentType = "application/pdf";
    } else {
      const zip = new JSZip();
      packed.parts.forEach((part, index) => zip.file(partFileName(label, index, packed.parts.length), part));
      bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
      fileName = `${label}-partes.zip`;
      contentType = "application/zip";
    }

    const token = crypto.randomUUID();
    const path = folder + stamp + "-" + fileName;
    await bucket.file(path).save(bytes, {
      metadata: {
        contentType,
        contentDisposition: `attachment; filename="${fileName}"`,
        metadata: { firebaseStorageDownloadTokens: token },
      },
    });
    const url =
      "https://firebasestorage.googleapis.com/v0/b/" +
      bucket.name +
      "/o/" +
      encodeURIComponent(path) +
      "?alt=media&token=" +
      token;
    return {
      url,
      fileName,
      parts: packed.parts.length,
      pages: packed.pages,
      compressed: packed.compressed,
      skipped: packed.skipped.map((doc) => `${doc.awbNumber}: ${doc.label} (${doc.name})`),
      documents: docs.length,
    };
  }
);

// Admin corrects a submitted trip request's date, pick up time, From or To. The
// customer is emailed (and notified on their phone) with what changed, and the
// edit is kept on the request.
exports.updateTripDetails = onCall(
  { invoker: "public", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
    await requireAdmin(request.auth.uid);
    const { requestId } = request.data || {};
    if (!requestId) throw new HttpsError("invalid-argument", "requestId is required.");
    const checked = validateTripDetails(request.data);
    if (!checked.ok) throw new HttpsError("invalid-argument", checked.message);

    const db = admin.firestore();
    const ref = db.collection("tripRequests").doc(requestId);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const current = snap.data();
    if (current.status === "cancelled") {
      throw new HttpsError("failed-precondition", "This trip request was cancelled, so it can't be edited.");
    }
    const changes = diffTripDetails(current, checked.values);
    if (changes.length === 0) return { success: true, changed: false, emailed: false };

    const adminSnap = await db.collection("users").doc(request.auth.uid).get();
    const adminName = String(adminSnap.data()?.name || request.auth.token.email || "admin");
    const updated = { ...current, ...checked.values };
    await ref.update({
      ...checked.values,
      updatedAt: Date.now(),
      adminEdits: admin.firestore.FieldValue.arrayUnion({ at: Date.now(), by: adminName, changes }),
    });

    let emailed = false;
    if (current.customerEmail && isNotificationEmail(current.customerEmail)) {
      try {
        const list = changes
          .map(
            (c) =>
              "<li><b>" + escapeHtml(c.field) + ":</b> " + escapeHtml(c.from) + " &rarr; <b>" + escapeHtml(c.to) + "</b></li>"
          )
          .join("");
        await buildTransporter().sendMail({
          from: `"ACK Freight" <${GMAIL_USER.value()}>`,
          to: current.customerEmail,
          subject: "ACK Freight — Your trip request was updated",
          html: buildTripRequestEmailHtml(
            "Your trip request was updated",
            "ACK Freight updated your trip request. What changed:</p><ul>" + list + "</ul><p>The full request, as it stands now:",
            updated
          ),
        });
        emailed = true;
      } catch (err) {
        logger.error("Failed to email customer about the trip update:", err);
      }
    }
    try {
      const customerSnap = current.customerId ? await db.collection("users").doc(current.customerId).get() : null;
      const token = customerSnap && customerSnap.exists ? customerSnap.data().pushToken : null;
      if (token) {
        await sendExpoPush(
          [token],
          "Trip request updated",
          changes.map((c) => c.field + ": " + c.to).join(" · "),
          { type: "tripProgress", requestId }
        );
      }
    } catch (err) {
      logger.warn("Push about the trip update failed:", err);
    }
    return { success: true, changed: true, emailed };
  }
);

// Breadcrumb trail per trip and driver (locationTrails/{requestId}__{uid}), kept
// after the trip is over so an admin can check the route later. Never allowed to
// break the action that triggered it.
async function appendTrailPoint(db, requestId, uid, driverName, point, force) {
  try {
    const ref = db.collection("locationTrails").doc(requestId + "__" + uid);
    const snap = await ref.get();
    const trail = snap.exists ? snap.data() : null;
    if (((trail && trail.count) || 0) >= MAX_TRAIL_POINTS) return;
    if (!force && !shouldRecordPoint(trail && trail.last, point)) return;
    await ref.set(
      {
        requestId,
        driverId: uid,
        driverName: driverName || (trail && trail.driverName) || "",
        last: point,
        count: admin.firestore.FieldValue.increment(1),
        points: admin.firestore.FieldValue.arrayUnion(point),
      },
      { merge: true }
    );
  } catch (err) {
    logger.warn("Couldn't write the location trail:", err);
  }
}

async function recordTrailEvent(db, requestId, uid, driverName, stamp) {
  if (!stamp) return;
  await appendTrailPoint(db, requestId, uid, driverName, { lat: stamp.lat, lng: stamp.lng, t: stamp.at }, true);
}

function driverNameOnRequest(lines, uid) {
  const line = (lines || []).find((l) => l.assignedDriverId === uid);
  return (line && line.assignedDriverName) || "";
}

// Admin joins two trip requests that carry the same AWB: the documents one is
// missing (AWB, Letter of Authorization, Delivery Order, import fee files) are
// copied in from the other, then the duplicate AWB leaves the other request, or the
// whole request is cancelled when nothing else is left on it. An AWB that already
// started is never removed.
exports.mergeDuplicateRequests = onCall({ invoker: "public", timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { keepRequestId, mergeRequestId } = request.data || {};
  if (!keepRequestId || !mergeRequestId || keepRequestId === mergeRequestId) {
    throw new HttpsError("invalid-argument", "Pick two different trip requests.");
  }
  const db = admin.firestore();
  const keepRef = db.collection("tripRequests").doc(keepRequestId);
  const otherRef = db.collection("tripRequests").doc(mergeRequestId);
  const adminSnap = await db.collection("users").doc(request.auth.uid).get();
  const adminName = String(adminSnap.data()?.name || request.auth.token.email || "admin");

  let plan;
  await db.runTransaction(async (tx) => {
    const [keepSnap, otherSnap] = await Promise.all([tx.get(keepRef), tx.get(otherRef)]);
    if (!keepSnap.exists || !otherSnap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const keep = keepSnap.data();
    const other = otherSnap.data();
    if (keep.status === "cancelled" || other.status === "cancelled") {
      throw new HttpsError("failed-precondition", "A cancelled trip request can't be merged.");
    }
    if (keep.customerId !== other.customerId) {
      throw new HttpsError("failed-precondition", "These trip requests belong to different customers, so they can't be merged.");
    }
    plan = planMerge(keep, other);
    if (plan.pairs.length === 0) {
      throw new HttpsError("failed-precondition", "These trip requests have no AWB in common.");
    }
    const copiedList = plan.pairs
      .flatMap((p) => p.copied.map((c) => p.awbNumber + ": " + c))
      .concat(plan.feeToAdd.map((f) => "Import fee: " + String(f.name || "file")));
    tx.update(keepRef, {
      awbLines: applyPatches(keep.awbLines || [], plan.pairs),
      importFeeFiles: [...(keep.importFeeFiles || []), ...plan.feeToAdd],
      updatedAt: Date.now(),
      mergedFrom: admin.firestore.FieldValue.arrayUnion({
        requestId: mergeRequestId,
        at: Date.now(),
        by: adminName,
        awbs: plan.pairs.map((p) => p.awbNumber),
        copied: copiedList,
      }),
    });
  });

  // The duplicate AWBs leave the other request (only those that haven't started).
  const otherLines = ((await otherRef.get()).data() || {}).awbLines || [];
  const removable = plan.pairs.filter((p) => p.removable).map((p) => p.otherIndex);
  let duplicateCancelled = false;
  if (removable.length > 0 && removable.length === otherLines.length) {
    await otherRef.update({
      status: "cancelled",
      mergedInto: keepRequestId,
      awbKeys: [],
      updatedAt: Date.now(),
    });
    duplicateCancelled = true;
  } else {
    // Highest first, so removing one doesn't shift the position of the next.
    for (const awbIndex of [...removable].sort((a, b) => b - a)) {
      await exports.removeAwbLine.run({ auth: request.auth, data: { requestId: mergeRequestId, awbIndex } });
    }
  }
  return {
    success: true,
    copied: plan.pairs.flatMap((p) => p.copied.map((c) => p.awbNumber + ": " + c)),
    importFeeAdded: plan.feeToAdd.length,
    conflicts: plan.pairs.flatMap((p) => p.conflicts.map((c) => p.awbNumber + ": " + c)),
    removedFromDuplicate: duplicateCancelled ? otherLines.length : removable.length,
    duplicateCancelled,
    leftInDuplicate: plan.pairs.filter((p) => !p.removable).length,
  };
});

// Internal messages between admins and drivers (never drivers to each other).
// One thread per driver, shared by every admin: conversations/{driverId} holds the
// summary and unread counts, conversations/{driverId}/messages the messages. Only
// these functions write them. The recipient gets a push that opens the chat.
exports.sendMessage = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const uid = request.auth.uid;
  const db = admin.firestore();
  const callerSnap = await db.collection("users").doc(uid).get();
  const caller = callerSnap.data() || {};
  const role = caller.role;

  const cleaned = cleanMessageText((request.data || {}).text);
  if (!cleaned.ok) throw new HttpsError("invalid-argument", cleaned.message);
  const targets = messageTargets(role, uid, request.data);
  if (!targets.ok) throw new HttpsError(role === "driver" ? "permission-denied" : "invalid-argument", targets.message);
  if (role === "driver" && caller.active === false) {
    throw new HttpsError("permission-denied", "Your account is inactive.");
  }

  const senderName = String(caller.name || request.auth.token.email || (role === "admin" ? "ACK Freight" : "Driver"));
  const now = Date.now();
  const preview = previewText(cleaned.text);
  const FieldValue = admin.firestore.FieldValue;

  // Only real drivers can have a thread.
  const driverDocs = await Promise.all(targets.driverIds.map((id) => db.collection("users").doc(id).get()));
  const drivers = driverDocs.filter((d) => d.exists && d.data().role === "driver");
  if (drivers.length === 0) throw new HttpsError("not-found", "No driver to message.");

  for (const driverDoc of drivers) {
    const driverId = driverDoc.id;
    const driver = driverDoc.data();
    const convoRef = db.collection("conversations").doc(driverId);
    await convoRef.collection("messages").add({
      text: cleaned.text,
      senderId: uid,
      senderName,
      senderRole: role,
      createdAt: now,
    });
    await convoRef.set(
      {
        driverId,
        driverName: String(driver.name || ""),
        lastMessage: preview,
        lastAt: now,
        lastSenderRole: role,
        lastSenderName: senderName,
        [role === "admin" ? "unreadForDriver" : "unreadForAdmin"]: FieldValue.increment(1),
      },
      { merge: true }
    );
    if (role === "admin") {
      await sendExpoPush([driver.pushToken], senderName, preview, {
        type: "message",
        driverId,
        driverName: String(driver.name || ""),
      });
    }
  }

  if (role === "driver") {
    const admins = await db.collection("users").where("role", "==", "admin").get();
    await sendExpoPush(
      admins.docs.map((d) => d.data().pushToken),
      senderName,
      preview,
      { type: "message", driverId: uid, driverName: senderName }
    );
  }
  return { success: true, sent: drivers.length };
});

// Opening a chat clears that side's unread count (admins share one count per thread).
exports.markMessagesRead = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const db = admin.firestore();
  const role = ((await db.collection("users").doc(request.auth.uid).get()).data() || {}).role;
  const { driverId } = request.data || {};
  if (role === "driver") {
    await db.collection("conversations").doc(request.auth.uid).set({ unreadForDriver: 0 }, { merge: true });
  } else if (role === "admin" && driverId) {
    await db.collection("conversations").doc(String(driverId)).set({ unreadForAdmin: 0 }, { merge: true });
  } else {
    throw new HttpsError("permission-denied", "Not allowed.");
  }
  return { success: true };
});

exports.markAwbPickedUp = onCall({ invoker: "public" }, async (request) => {
  let trailStamp = null;
  let trailName = "";
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const { requestId, awbIndexes } = request.data || {};
  if (!requestId || !Array.isArray(awbIndexes) || awbIndexes.length === 0) {
    throw new HttpsError("invalid-argument", "requestId and a non-empty awbIndexes array are required.");
  }
  const db = admin.firestore();
  await driverProfileOrThrow(db, request.auth.uid);
  const ref = db.collection("tripRequests").doc(requestId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Trip request not found.");
    const nowMs = Date.now();
    const picked = applyPickup(snap.data().awbLines || [], request.auth.uid, new Set(awbIndexes), nowMs);
    trailStamp = stampPoint(snap.data(), request.auth.uid, request.data.location, nowMs);
    trailName = driverNameOnRequest(snap.data().awbLines, request.auth.uid);
    picked.awbLines = stampTransitions(snap.data().awbLines || [], picked.awbLines, trailStamp);
    if (!picked.changed) {
      throw new HttpsError("failed-precondition", "No in-progress AWB lines to mark picked up.");
    }
    tx.update(ref, {
      awbLines: picked.awbLines,
      status: picked.status,
      assignedDriverIds: picked.assignedDriverIds,
      assignedDriverNames: picked.assignedDriverNames,
      updatedAt: Date.now(),
    });
  });
  await recordTrailEvent(db, requestId, request.auth.uid, trailName, trailStamp);
  return { success: true };
});

exports.startMyAwbLines = onCall({ invoker: "public" }, async (request) => {
  let trailStamp = null;
  let trailName = "";
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  const { requestId } = request.data || {};
  if (!requestId) {
    throw new HttpsError("invalid-argument", "requestId is required.");
  }

  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new HttpsError("not-found", "Trip request not found.");
    }
    const data = snap.data();
    const nowMs = Date.now();
    const started = applyStart(data.awbLines || [], request.auth.uid, nowMs);
    trailStamp = stampPoint(data, request.auth.uid, request.data.location, nowMs);
    trailName = driverNameOnRequest(data.awbLines, request.auth.uid);
    started.awbLines = stampTransitions(data.awbLines || [], started.awbLines, trailStamp);
    if (!started.changed) {
      throw new HttpsError(
        "failed-precondition",
        "No assigned AWB lines were ready for this driver to start."
      );
    }
    tx.update(ref, {
      awbLines: started.awbLines,
      status: started.status,
      assignedDriverIds: started.assignedDriverIds,
      assignedDriverNames: started.assignedDriverNames,
      updatedAt: Date.now(),
    });
  });
  await recordTrailEvent(admin.firestore(), requestId, request.auth.uid, trailName, trailStamp);

  return { success: true };
});

// A driver can have several AWBs in progress on one trip request but run
// them as separate physical trips (e.g. one drop-off this morning, another
// this afternoon) — awbIndexes lets them complete just the subset they
// actually finished just now, leaving the rest in_progress for later.
exports.completeMyAwbLines = onCall({ invoker: "public" }, async (request) => {
  let trailStamp = null;
  let trailName = "";
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  const { requestId, tripLogId, awbIndexes } = request.data || {};
  if (!requestId || !tripLogId || !Array.isArray(awbIndexes) || awbIndexes.length === 0) {
    throw new HttpsError(
      "invalid-argument",
      "requestId, tripLogId, and a non-empty awbIndexes array are required."
    );
  }
  const indexSet = new Set(awbIndexes);

  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new HttpsError("not-found", "Trip request not found.");
    }
    const data = snap.data();
    const nowMs = Date.now();
    const completed = applyComplete(data.awbLines || [], request.auth.uid, indexSet, tripLogId);
    trailStamp = stampPoint(data, request.auth.uid, request.data.location, nowMs);
    trailName = driverNameOnRequest(data.awbLines, request.auth.uid);
    completed.awbLines = stampTransitions(data.awbLines || [], completed.awbLines, trailStamp);
    if (!completed.changed) {
      throw new HttpsError(
        "failed-precondition",
        "No matching picked-up AWB lines to complete for this driver."
      );
    }
    const updates = {
      awbLines: completed.awbLines,
      status: completed.status,
      assignedDriverIds: completed.assignedDriverIds,
      assignedDriverNames: completed.assignedDriverNames,
      updatedAt: Date.now(),
    };
    // Keep the pin while any of this driver's lines are still started or
    // picked up. Other AWBs on the same request may still be on the road.
    if (!driverStillOnTrip(completed.awbLines, request.auth.uid)) {
      updates[`driverLocations.${request.auth.uid}`] = admin.firestore.FieldValue.delete();
    }
    tx.update(ref, updates);
  });

  await recordTrailEvent(db, requestId, request.auth.uid, trailName, trailStamp);
  const finished = await ref.get();
  await lockCompletedPay(db, requestId, [...indexSet], finished.data());

  return { success: true };
});

// Customer-only. Returns proof files for trip logs linked from this request.
// Does not open the trips collection to the client.
exports.getTripRequestProofs = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  const { requestId } = request.data || {};
  if (!requestId) {
    throw new HttpsError("invalid-argument", "requestId is required.");
  }

  const db = admin.firestore();
  const reqSnap = await db.collection("tripRequests").doc(requestId).get();
  if (!reqSnap.exists) {
    throw new HttpsError("not-found", "Trip request not found.");
  }
  const tripRequest = reqSnap.data();
  if (tripRequest.customerId !== request.auth.uid) {
    throw new HttpsError("permission-denied", "You can only view proof for your own requests.");
  }

  const tripIds = [
    ...new Set((tripRequest.awbLines || []).map((line) => line.tripLogId).filter(Boolean)),
  ];
  const tripById = {};
  const tripSnaps = await Promise.all(tripIds.map((id) => db.collection("trips").doc(id).get()));
  tripSnaps.forEach((snap) => {
    if (snap.exists) tripById[snap.id] = snap.data();
  });

  return { proofs: proofsForRequest(tripRequest, tripById) };
});

// Called every ~20-30s from a driver's phone while they have at least one
// AWB line in progress on this request — powers the live map customers and
// admins see. Only the driver's own entry in the driverLocations map is
// ever touched; other drivers' pins on the same request are untouched.
exports.updateMyLiveLocation = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  const { requestId, lat, lng } = request.data || {};
  if (!requestId || typeof lat !== "number" || typeof lng !== "number") {
    throw new HttpsError("invalid-argument", "requestId, lat, and lng are required.");
  }

  const db = admin.firestore();
  const ref = db.collection("tripRequests").doc(requestId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Trip request not found.");
  }
  const data = snap.data();
  const hasActiveLine = driverStillOnTrip(data.awbLines || [], request.auth.uid);
  if (!hasActiveLine) {
    throw new HttpsError(
      "failed-precondition",
      "You don't have an in-progress AWB line on this trip request."
    );
  }

  const pingAt = Date.now();
  await ref.update({
    [`driverLocations.${request.auth.uid}`]: { lat, lng, updatedAt: pingAt },
  });
  await appendTrailPoint(
    db,
    requestId,
    request.auth.uid,
    driverNameOnRequest(data.awbLines, request.auth.uid),
    { lat, lng, t: pingAt },
    false
  );

  return { success: true };
});

// --- QuickBooks Online integration ---
// Connection (access/refresh tokens + realmId) lives in one server-only
// Firestore doc — firestore.rules denies all client read/write on it, so the
// only way in or out is through these functions via the Admin SDK.

function qbConnectionRef() {
  return admin.firestore().collection("quickbooksAuth").doc("connection");
}

function qbBasicAuthHeader() {
  return "Basic " + Buffer.from(`${QB_CLIENT_ID.value()}:${QB_CLIENT_SECRET.value()}`).toString("base64");
}

async function qbApiRequest(accessToken, realmId, path, options = {}) {
  const res = await fetch(`${QB_API_BASE}/v3/company/${realmId}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  // Intuit's own tid for this exact request — including it in our logs is
  // what lets Intuit support actually locate a specific failed call.
  const intuitTid = res.headers.get("intuit_tid");
  if (!res.ok) {
    logger.error("QuickBooks API error:", { path, status: res.status, intuitTid, data });
    const err = new HttpsError(
      "internal",
      data?.Fault?.Error?.[0]?.Message || "QuickBooks API request failed."
    );
    err.qbStatus = res.status;
    err.intuitTid = intuitTid;
    throw err;
  }
  return data;
}

// Always does a real refresh call and persists the result — Intuit rotates
// the refresh token on every refresh, so the new one always gets saved
// back, or the next refresh would fail.
async function refreshQuickBooksToken(refreshToken) {
  const tokenRes = await fetch(QB_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: qbBasicAuthHeader(),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  const tokenData = await tokenRes.json();
  if (!tokenRes.ok) {
    logger.error("QuickBooks token refresh failed:", {
      intuitTid: tokenRes.headers.get("intuit_tid"),
      tokenData,
    });
    throw new HttpsError(
      "internal",
      "Couldn't refresh the QuickBooks connection. Try reconnecting from Dispatch."
    );
  }

  await qbConnectionRef().update({
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresAt: Date.now() + tokenData.expires_in * 1000,
  });

  return tokenData.access_token;
}

// The single entry point every QuickBooks API call goes through: gets a
// (proactively refreshed if near expiry) access token, makes the call, and
// — if QuickBooks still rejects it as unauthorized (token revoked
// externally, expired between our check and the request landing, etc.) —
// forces one real refresh and retries exactly once before giving up.
async function callQuickBooks(path, options = {}) {
  const snap = await qbConnectionRef().get();
  if (!snap.exists) {
    throw new HttpsError("failed-precondition", "QuickBooks isn't connected yet.");
  }
  const data = snap.data();
  const { realmId } = data;
  let accessToken =
    Date.now() < data.expiresAt - 60000
      ? data.accessToken
      : await refreshQuickBooksToken(data.refreshToken);

  try {
    return await qbApiRequest(accessToken, realmId, path, options);
  } catch (err) {
    if (err.qbStatus === 401) {
      accessToken = await refreshQuickBooksToken(data.refreshToken);
      return await qbApiRequest(accessToken, realmId, path, options);
    }
    throw err;
  }
}

async function requireAdmin(uid) {
  const callerSnap = await admin.firestore().collection("users").doc(uid).get();
  if (callerSnap.data()?.role !== "admin") {
    throw new HttpsError("permission-denied", "Admins only.");
  }
}

function qbQueryEscape(value) {
  return String(value).replace(/'/g, "\\'");
}

// Returns both the QuickBooks customer id and the email to actually bill —
// if the customer already exists in QuickBooks, their email on file there
// takes precedence over ACK's own copy (which may be stale if it was edited
// directly in QuickBooks); for a brand-new customer there's nothing in
// QuickBooks yet, so ACK's email is used to seed it.
async function findOrCreateQuickBooksCustomer(name, email) {
  const query = `select * from Customer where DisplayName = '${qbQueryEscape(name)}'`;
  const result = await callQuickBooks(`/query?query=${encodeURIComponent(query)}`);
  const existing = result.QueryResponse?.Customer?.[0];
  if (existing) {
    return { id: existing.Id, email: existing.PrimaryEmailAddr?.Address || email || null };
  }

  const created = await callQuickBooks("/customer", {
    method: "POST",
    body: JSON.stringify({
      DisplayName: name,
      PrimaryEmailAddr: email ? { Address: email } : undefined,
    }),
  });
  return { id: created.Customer.Id, email: created.Customer.PrimaryEmailAddr?.Address || email || null };
}

// Every invoice line needs a QuickBooks Item to reference — reuse one
// shared "Freight Service" item across all invoices rather than creating a
// new one each time.
async function findOrCreateFreightServiceItem() {
  const query = "select * from Item where Name = 'Freight Service'";
  const result = await callQuickBooks(`/query?query=${encodeURIComponent(query)}`);
  const existing = result.QueryResponse?.Item?.[0];
  if (existing) return existing.Id;

  const incomeQuery = "select * from Account where AccountType = 'Income' MAXRESULTS 1";
  const incomeResult = await callQuickBooks(`/query?query=${encodeURIComponent(incomeQuery)}`);
  const incomeAccount = incomeResult.QueryResponse?.Account?.[0];
  if (!incomeAccount) {
    throw new HttpsError("failed-precondition", "No income account found in QuickBooks.");
  }

  const created = await callQuickBooks("/item", {
    method: "POST",
    body: JSON.stringify({
      Name: "Freight Service",
      Type: "Service",
      IncomeAccountRef: { value: incomeAccount.Id },
    }),
  });
  return created.Item.Id;
}

function qbPendingStateRef() {
  return admin.firestore().collection("quickbooksAuth").doc("pendingState");
}

// Builds the Intuit authorize URL server-side (so the client never needs
// the client ID hardcoded twice) and registers a one-time CSRF state value
// that quickbooksOAuthCallback checks before trusting the redirect back —
// without this, anything hitting the callback URL with a stolen/guessed
// authorization code would be accepted.
exports.startQuickBooksAuth = onCall(
  { secrets: [QB_CLIENT_ID], invoker: "public" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be signed in.");
    }
    await requireAdmin(request.auth.uid);

    const state = crypto.randomBytes(24).toString("hex");
    await qbPendingStateRef().set({ state, createdAt: Date.now() });

    const params = new URLSearchParams({
      client_id: QB_CLIENT_ID.value(),
      response_type: "code",
      scope: "com.intuit.quickbooks.accounting",
      redirect_uri: QB_REDIRECT_URI,
      state,
    });
    return { authUrl: `https://appcenter.intuit.com/connect/oauth2?${params.toString()}` };
  }
);

// Intuit redirects the admin's browser here after they approve the
// connection on QuickBooks' own login/consent page — this exchanges the
// short-lived authorization code for the access/refresh tokens we store.
exports.quickbooksOAuthCallback = onRequest(
  { secrets: [QB_CLIENT_ID, QB_CLIENT_SECRET] },
  async (req, res) => {
    const { code, realmId, state, error } = req.query;
    if (error) {
      res.status(400).send(`QuickBooks authorization failed: ${error}`);
      return;
    }
    if (!code || !realmId || !state) {
      res.status(400).send("Missing code, realmId, or state from QuickBooks.");
      return;
    }

    const pendingSnap = await qbPendingStateRef().get();
    const pending = pendingSnap.data();
    const stateIsValid =
      pending && pending.state === state && Date.now() - pending.createdAt < 15 * 60 * 1000;
    if (!stateIsValid) {
      res
        .status(400)
        .send("This connection request has expired or is invalid — please try connecting again from Dispatch.");
      return;
    }
    await qbPendingStateRef().delete(); // one-time use

    try {
      const tokenRes = await fetch(QB_TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: qbBasicAuthHeader(),
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: String(code),
          redirect_uri: QB_REDIRECT_URI,
        }),
      });
      const tokenData = await tokenRes.json();
      if (!tokenRes.ok) {
        logger.error("QuickBooks token exchange failed:", {
          intuitTid: tokenRes.headers.get("intuit_tid"),
          tokenData,
        });
        res.status(500).send("Couldn't complete QuickBooks connection. Check function logs.");
        return;
      }

      await qbConnectionRef().set({
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        realmId: String(realmId),
        environment: QB_ENVIRONMENT,
        connectedAt: Date.now(),
        expiresAt: Date.now() + tokenData.expires_in * 1000,
      });

      try {
        const companyInfo = await qbApiRequest(
          tokenData.access_token,
          String(realmId),
          `/companyinfo/${realmId}`
        );
        await qbConnectionRef().update({
          companyName: companyInfo.CompanyInfo?.CompanyName || null,
        });
      } catch (err) {
        logger.error("Failed to fetch QuickBooks company info:", err);
      }

      res.status(200).send(
        "<html><body style='font-family:sans-serif;text-align:center;padding:60px;'>" +
          "<h2>QuickBooks connected!</h2><p>You can close this tab and go back to ACK Freight.</p>" +
          "</body></html>"
      );
    } catch (err) {
      logger.error("quickbooksOAuthCallback error:", err);
      res.status(500).send("Something went wrong connecting QuickBooks.");
    }
  }
);

exports.getQuickBooksStatus = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const snap = await qbConnectionRef().get();
  if (!snap.exists) return { connected: false };
  const data = snap.data();
  return {
    connected: true,
    companyName: data.companyName || null,
    environment: data.environment || QB_ENVIRONMENT,
    realmId: data.realmId,
  };
});

exports.disconnectQuickBooks = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  await qbConnectionRef().delete();
  return { success: true };
});

// Computes the invoice amount from the customer's configured rate, finds or
// creates that customer in QuickBooks, creates the invoice, and emails it —
// then flips the trip request to "invoiced" the same way the manual button
// does. Only completed, not-yet-invoiced requests are eligible.
exports.sendQuickBooksInvoice = onCall(
  { secrets: [QB_CLIENT_ID, QB_CLIENT_SECRET], invoker: "public" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be signed in.");
    }
    await requireAdmin(request.auth.uid);

    const { requestId } = request.data || {};
    if (!requestId) {
      throw new HttpsError("invalid-argument", "requestId is required.");
    }

    const db = admin.firestore();
    const reqRef = db.collection("tripRequests").doc(requestId);
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists) {
      throw new HttpsError("not-found", "Trip request not found.");
    }
    const tripRequest = reqSnap.data();

    if (tripRequest.status !== "completed") {
      throw new HttpsError("failed-precondition", "Only completed trip requests can be invoiced.");
    }
    if (tripRequest.quickbooksInvoiceId) {
      throw new HttpsError("failed-precondition", "This trip request was already invoiced.");
    }

    const customerRef = db.collection("users").doc(tripRequest.customerId);
    const customerSnap = await customerRef.get();
    const customer = customerSnap.data();
    if (!customer?.billType || !customer?.billRate) {
      throw new HttpsError(
        "failed-precondition",
        "Set a billing rate for this customer before sending an invoice."
      );
    }

    const amount =
      customer.billType === "perTrip"
        ? customer.billRate
        : customer.billType === "perUld"
        ? uldCountForLines(tripRequest.awbLines) * customer.billRate
        : (tripRequest.awbLines || []).reduce((sum, l) => sum + (l.kilograms || 0), 0) *
          customer.billRate;

    if (!amount || amount <= 0) {
      throw new HttpsError(
        "failed-precondition",
        "Computed invoice amount is $0 — check the customer's billing rate and this trip's AWB weights and ULD counts."
      );
    }

    let qbCustomerId = customer.quickbooksCustomerId;
    if (!qbCustomerId) {
      const found = await findOrCreateQuickBooksCustomer(tripRequest.customerName, tripRequest.customerEmail);
      qbCustomerId = found.id;
      await customerRef.update({ quickbooksCustomerId: qbCustomerId });
    }

    // QuickBooks' invoice /send endpoint throws a server-side
    // NullPointerException when the underlying Customer record has no email
    // on file — even when the invoice's own BillEmail is set. Always fetch
    // the live Customer record and, if it has no email, patch one in before
    // ever attempting to send.
    const qbCustomer = (await callQuickBooks(`/customer/${qbCustomerId}`)).Customer;
    const billEmail = qbCustomer.PrimaryEmailAddr?.Address || tripRequest.customerEmail || null;
    if (billEmail && !qbCustomer.PrimaryEmailAddr?.Address) {
      await callQuickBooks("/customer", {
        method: "POST",
        body: JSON.stringify({
          Id: qbCustomer.Id,
          SyncToken: qbCustomer.SyncToken,
          sparse: true,
          PrimaryEmailAddr: { Address: billEmail },
        }),
      });
    }

    const itemId = await findOrCreateFreightServiceItem();

    const awbNumbers = (tripRequest.awbLines || [])
      .map((l) => l.awbNumber)
      .filter(Boolean)
      .join(", ");
    const description = `Freight service: ${tripRequest.from} → ${tripRequest.to} on ${tripRequest.tripDate} — AWB ${awbNumbers || "N/A"}`;

    const invoice = await callQuickBooks("/invoice", {
      method: "POST",
      body: JSON.stringify({
        CustomerRef: { value: qbCustomerId },
        BillEmail: billEmail ? { Address: billEmail } : undefined,
        EmailStatus: "NeedToSend",
        // These invoices are informational — no "Ways to pay" / online
        // payment button should appear on them.
        AllowOnlineCreditCardPayment: false,
        AllowOnlineACHPayment: false,
        Line: [
          {
            Amount: amount,
            DetailType: "SalesItemLineDetail",
            Description: description,
            SalesItemLineDetail: {
              ItemRef: { value: itemId },
              Qty: 1,
              UnitPrice: amount,
              // "NON" is QuickBooks' built-in non-taxable tax code — this is
              // a freight service, not a taxed sale.
              TaxCodeRef: { value: "NON" },
            },
          },
        ],
      }),
    });

    const invoiceId = invoice.Invoice.Id;
    const invoiceNumber = invoice.Invoice.DocNumber;

    // The invoice itself now exists in QuickBooks regardless of what happens
    // next — record that immediately so a failure in the email-send step
    // (QuickBooks' sandbox email API is known to be flaky) can't cause a
    // retry to create a duplicate invoice for the same trip request.
    await reqRef.update({
      status: "invoiced",
      quickbooksInvoiceId: invoiceId,
      quickbooksInvoiceNumber: invoiceNumber || null,
      invoicedAt: Date.now(),
      updatedAt: Date.now(),
    });

    let emailSent = false;
    if (billEmail) {
      // Intuit's /send endpoint has a known intermittent NullPointerException
      // when passed a redundant sendTo that matches the invoice's own
      // BillEmail (already set at creation) — try the plain call first, and
      // only fall back to the explicit sendTo if that still fails.
      try {
        await callQuickBooks(`/invoice/${invoiceId}/send`, { method: "POST" });
        emailSent = true;
      } catch (err) {
        logger.error("QuickBooks invoice send (no sendTo) failed, retrying with sendTo:", err);
        try {
          await callQuickBooks(`/invoice/${invoiceId}/send?sendTo=${encodeURIComponent(billEmail)}`, {
            method: "POST",
          });
          emailSent = true;
        } catch (err2) {
          logger.error("QuickBooks invoice created but emailing it failed both ways:", err2);
        }
      }
    }

    return { success: true, invoiceId, invoiceNumber: invoiceNumber || null, amount, emailSent };
  }
);

exports.sendDailyTripSummary = onSchedule(
  {
    schedule: "59 23 * * *",
    timeZone: TIME_ZONE,
    secrets: [GMAIL_USER, GMAIL_APP_PASSWORD],
  },
  async () => {
    await sendDailySummary();
  }
);

// Admins can browse everything drivers/admins have deleted (deleteTrip's
// audit snapshot) and put one back if it was a mistake.
exports.listDeletedTrips = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const db = admin.firestore();
  const snap = await db
    .collection("deletedTrips")
    .orderBy("deletedAt", "desc")
    .limit(100)
    .get();

  return {
    deletedTrips: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
  };
});

exports.restoreDeletedTrip = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const { deletedTripId } = request.data || {};
  if (!deletedTripId) {
    throw new HttpsError("invalid-argument", "deletedTripId is required.");
  }

  const db = admin.firestore();
  const ref = db.collection("deletedTrips").doc(deletedTripId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Deleted trip record not found.");
  }
  const data = snap.data();
  if (data.restoredAt) {
    throw new HttpsError("failed-precondition", "This trip was already restored.");
  }

  await db.collection("trips").doc(data.tripId).set(data.trip);
  await ref.update({ restoredAt: Date.now(), restoredBy: request.auth.uid });

  return { success: true, tripId: data.tripId };
});

// The users collection's own Firestore rules only let an admin touch
// payType/payRate/billType/billRate directly — role is deliberately not
// client-writable, so fixing a wrong signup (e.g. a customer who signed up
// as a driver by mistake) has to go through here instead.
const VALID_ROLES = ["admin", "driver", "customer"];
exports.setUserRole = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const { uid, role } = request.data || {};
  if (!uid || !VALID_ROLES.includes(role)) {
    throw new HttpsError("invalid-argument", "uid and a valid role are required.");
  }

  const db = admin.firestore();
  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "User not found.");
  }

  await ref.update({ role });
  return { success: true };
});

// Changes both the Auth login credential and the denormalized Firestore
// copy — updating only the Firestore doc would leave the user logging in
// with their old email while the app shows the new one.
exports.updateUserEmail = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const { uid, email } = request.data || {};
  if (!uid || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError("invalid-argument", "uid and a valid email are required.");
  }

  const db = admin.firestore();
  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "User not found.");
  }

  try {
    await admin.auth().updateUser(uid, { email });
  } catch (err) {
    if (err.code === "auth/email-already-exists") {
      throw new HttpsError("already-exists", "Another account already uses that email.");
    }
    throw new HttpsError("internal", err.message || "Failed to update the login email.");
  }
  await ref.update({ email });

  return { success: true };
});

// Sets a user's password directly — no need to know their old one. Useful
// for a locked-out user or fixing a bad signup. Firebase Auth requires at
// least 6 characters; nothing here ever logs the password value itself.
exports.updateUserPassword = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const { uid, password } = request.data || {};
  if (!uid || typeof password !== "string" || password.length < 6) {
    throw new HttpsError(
      "invalid-argument",
      "uid and a password of at least 6 characters are required."
    );
  }

  const db = admin.firestore();
  const snap = await db.collection("users").doc(uid).get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "User not found.");
  }

  try {
    await admin.auth().updateUser(uid, { password });
  } catch (err) {
    throw new HttpsError("internal", err.message || "Failed to update the password.");
  }

  return { success: true };
});

// Alternative to deleteUserAccount for a user with trip history — deleting
// them would orphan nothing (trips/trip requests denormalize their own
// name/email), but it's nicer to keep the account around for the record.
// Disabling at the Auth level actually blocks sign-in (not just an app-side
// flag), and the mirrored Firestore field lets the UI show status without
// an extra Auth lookup.
exports.setUserActive = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const { uid, active } = request.data || {};
  if (!uid || typeof active !== "boolean") {
    throw new HttpsError("invalid-argument", "uid and a boolean active are required.");
  }
  if (uid === request.auth.uid) {
    throw new HttpsError("failed-precondition", "You can't deactivate your own account.");
  }

  const db = admin.firestore();
  const snap = await db.collection("users").doc(uid).get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "User not found.");
  }

  try {
    await admin.auth().updateUser(uid, { disabled: !active });
  } catch (err) {
    if (err.code !== "auth/user-not-found") {
      throw new HttpsError("internal", err.message || "Failed to update the account.");
    }
  }
  await db.collection("users").doc(uid).update({ active });

  return { success: true };
});

// Removes the account entirely — both the Auth login and the Firestore
// profile. Historical trips/trip requests keep their own denormalized copy
// of the driver/customer name and email, so they stay readable afterward.
exports.deleteUserAccount = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Must be signed in.");
  }
  await requireAdmin(request.auth.uid);

  const { uid } = request.data || {};
  if (!uid) {
    throw new HttpsError("invalid-argument", "uid is required.");
  }
  if (uid === request.auth.uid) {
    throw new HttpsError("failed-precondition", "You can't delete your own account.");
  }

  const db = admin.firestore();
  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "User not found.");
  }

  try {
    await admin.auth().deleteUser(uid);
  } catch (err) {
    if (err.code !== "auth/user-not-found") {
      throw new HttpsError("internal", err.message || "Failed to delete the login account.");
    }
  }
  await ref.delete();

  return { success: true };
});

async function verifyRecaptcha(token, secret) {
  if (!secret || !token) return false;
  const body = new URLSearchParams({ secret, response: token });
  const res = await fetch("https://www.google.com/recaptcha/api/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await res.json();
  return json.success === true;
}

// Public intake for ackfreight.com. Creates a pending lead for dispatch.
// Does not create a trip request until an admin approves it.
// ACK Guías (the air waybill app) sends a trip request here: a pickup order was
// created, or the cargo is ready for delivery. Protected by a shared secret that only
// ACK Guías and this function know. Sending the same order twice never makes two trip
// requests (the id comes from the order), and the customer must already exist in
// ACK Freight (found by email, else by name).
exports.guiasTripRequest = onRequest(
  {
    secrets: [GUIAS_SHARED_SECRET],
    invoker: "public",
    cors: false,
    memory: "1GiB",
    timeoutSeconds: 120,
    maxInstances: 5,
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "POST only" });
      return;
    }
    let expected = "";
    try {
      expected = GUIAS_SHARED_SECRET.value() || "";
    } catch (err) {
      expected = "";
    }
    if (!expected || !safeEqual(req.get("x-guias-secret"), expected)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const checked = validateGuiasPayload(req.body);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    const v = checked.value;
    const db = admin.firestore();

    const customerSnap = await db.collection("users").where("role", "==", "customer").get();
    const match = matchCustomer(
      customerSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
      { email: v.clientEmail, name: v.clientName }
    );
    if (!match.ok) {
      res.status(422).json({
        error: "customer_not_found",
        message:
          "ACK Freight has no single customer for " + (v.clientName || v.clientEmail) + " (" + match.reason + "). Create or fix the customer in ACK Freight, then send it again.",
      });
      return;
    }
    const customerId = match.customer.id;
    const customer = match.customer.data;

    const requestId = requestDocId(v.kind, v.externalId);
    const ref = db.collection("tripRequests").doc(requestId);
    if ((await ref.get()).exists) {
      res.status(200).json({ id: requestId, created: false });
      return;
    }

    // Documents go to this customer's folder for the request, like the ones uploaded in the app.
    const bucket = admin.storage().bucket();
    const awbLines = [];
    const skipped = [];
    for (let li = 0; li < v.awbLines.length; li++) {
      const line = v.awbLines[li];
      const files = { awbFile: null, loaFile: null, doFile: null };
      for (const doc of line.documents) {
        const buffer = Buffer.from(doc.contentBase64, "base64");
        const kind = sniffFile(buffer);
        if (!kind) {
          skipped.push(doc.name);
          continue;
        }
        const token = crypto.randomUUID();
        const path = "tripRequestDocs/" + customerId + "/" + requestId + "/" + doc.slot + "-" + li + "-" + Date.now() + "-" + safeName(doc.name);
        await bucket.file(path).save(buffer, {
          metadata: {
            contentType: kind === "pdf" ? "application/pdf" : kind === "png" ? "image/png" : "image/jpeg",
            metadata: { firebaseStorageDownloadTokens: token },
          },
        });
        files[doc.slot === "awb" ? "awbFile" : doc.slot === "loa" ? "loaFile" : "doFile"] = {
          url: "https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(path) + "?alt=media&token=" + token,
          name: doc.name,
        };
      }
      awbLines.push({
        awbNumber: line.awbNumber,
        qtyPieces: line.qtyPieces,
        type: line.type,
        kilograms: line.kilograms,
        lengthIn: null,
        widthIn: null,
        heightIn: null,
        hazmat: line.hazmat,
        unNumber: line.unNumber,
        hazmatClass: line.hazmatClass,
        ...files,
        assignedDriverId: null,
        assignedDriverName: null,
        status: "submitted",
        priority: "Normal",
      });
    }

    const now = Date.now();
    const label = v.kind === "pickup" ? "Pickup order" : "Cargo ready for delivery";
    try {
      await ref.create({
        customerId,
        customerName: customer.name || v.clientName,
        customerEmail: customer.email || v.clientEmail,
        submittedAt: now,
        tripDate: v.tripDate || todayDateString(),
        from: v.from,
        pickupTime: v.pickupTime || "08:00",
        to: v.to,
        personRequesting: v.personRequesting,
        notes: ("From ACK Guías · " + label + " " + v.externalId + (v.notes ? "\n" + v.notes : "")).slice(0, 2000),
        awbLines,
        importFeeFiles: [],
        assignedDriverIds: [],
        assignedDriverNames: [],
        status: "submitted",
        source: "ack-guias",
        externalRef: { system: "ack-guias", kind: v.kind, id: v.externalId },
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      // Another copy of the same order got there first.
      if (err && (err.code === 6 || /already exists/i.test(String(err.message)))) {
        res.status(200).json({ id: requestId, created: false });
        return;
      }
      logger.error("guiasTripRequest failed:", err);
      res.status(500).json({ error: "Couldn't create the trip request." });
      return;
    }
    res.status(201).json({ id: requestId, created: true, skippedDocuments: skipped });
  }
);

exports.websiteIntake = onRequest(
  { secrets: [INTAKE_SHARED_SECRET], invoker: "public", cors: false },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "POST only" });
      return;
    }
    const providedSecret = req.get("x-ack-intake-secret") || (req.body && req.body.secret) || "";
    const recaptchaSecret = process.env.RECAPTCHA_SECRET || "";
    const recaptchaPassed = await verifyRecaptcha(req.body && req.body.recaptchaToken, recaptchaSecret);
    let expectedSecret = "";
    try {
      expectedSecret = INTAKE_SHARED_SECRET.value() || "";
    } catch (err) {
      expectedSecret = "";
    }
    if (
      !intakeAuthorized({
        providedSecret,
        expectedSecret,
        recaptchaConfigured: !!recaptchaSecret,
        recaptchaPassed,
      })
    ) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const validated = validateIntakePayload(req.body || {});
    if (!validated.ok) {
      res.status(400).json({ error: "Missing fields", missing: validated.missing });
      return;
    }

    const ipHeader = req.get("x-forwarded-for") || req.ip || "unknown";
    const ip = String(ipHeader).split(",")[0].trim() || "unknown";
    const rateId = crypto.createHash("sha256").update(ip).digest("hex");
    const db = admin.firestore();
    const rateRef = db.collection("intakeRateLimits").doc(rateId);
    let allowed = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rateRef);
      const decision = rateLimitDecision(snap.exists ? snap.data().timestamps : [], Date.now());
      allowed = decision.allowed;
      tx.set(rateRef, { timestamps: decision.timestamps.slice(-MAX_TIMESTAMPS) });
    });
    if (!allowed) {
      res.status(429).json({ error: "Too many requests. Try again later." });
      return;
    }

    const leadRef = db.collection("leads").doc();
    await leadRef.set({
      ...validated.lead,
      createdAt: Date.now(),
    });
    res.status(201).json({ id: leadRef.id, status: "pending" });
  }
);

const MAX_TIMESTAMPS = 20;

exports.approveLead = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { leadId } = request.data || {};
  if (!leadId) throw new HttpsError("invalid-argument", "leadId is required.");

  const db = admin.firestore();
  const leadRef = db.collection("leads").doc(leadId);
  const leadSnap = await leadRef.get();
  if (!leadSnap.exists) throw new HttpsError("not-found", "Lead not found.");
  const lead = leadSnap.data();
  if (lead.status !== "pending") {
    throw new HttpsError("failed-precondition", "This lead is no longer pending.");
  }

  const customers = await db.collection("users").where("email", "==", lead.email).limit(5).get();
  const customerDoc = customers.docs.find((doc) => doc.data().role === "customer");
  if (!customerDoc) {
    throw new HttpsError(
      "failed-precondition",
      "No customer account uses this email yet. Create the customer, then approve the lead."
    );
  }
  const customer = customerDoc.data();
  const now = Date.now();
  const requestRef = db.collection("tripRequests").doc();
  await requestRef.set({
    customerId: customer.uid || customerDoc.id,
    customerName: customer.name || lead.contactName,
    customerEmail: customer.email || lead.email,
    submittedAt: now,
    tripDate: lead.tripDate || new Date().toLocaleDateString("en-CA", { timeZone: TIME_ZONE }),
    from: lead.from,
    pickupTime: lead.pickupTime || "",
    to: lead.to,
    personRequesting: lead.contactName,
    notes: lead.notes || "",
    awbLines: [
      {
        awbNumber: lead.awbNumber || `WEB-${leadId.slice(0, 6)}`,
        qtyPieces: lead.qtyPieces || 1,
        type: lead.type || "Loose",
        kilograms: lead.kilograms || 0,
        lengthIn: lead.lengthIn ?? null,
        widthIn: lead.widthIn ?? null,
        heightIn: lead.heightIn ?? null,
        hazmat: lead.hazmat === true,
        unNumber: lead.unNumber || "",
        hazmatClass: lead.hazmatClass || "",
        awbFile: null,
        loaFile: null,
        doFile: null,
        assignedDriverId: null,
        assignedDriverName: null,
        status: "submitted",
        priority: "Normal",
      },
    ],
    importFeeFiles: [],
    assignedDriverIds: [],
    assignedDriverNames: [],
    status: "submitted",
    leadId,
    createdAt: now,
    updatedAt: now,
  });
  await leadRef.update({
    status: "approved",
    tripRequestId: requestRef.id,
    approvedAt: now,
  });
  return { tripRequestId: requestRef.id };
});

exports.dismissLead = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { leadId } = request.data || {};
  if (!leadId) throw new HttpsError("invalid-argument", "leadId is required.");
  const ref = admin.firestore().collection("leads").doc(leadId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Lead not found.");
  if (snap.data().status !== "pending") {
    throw new HttpsError("failed-precondition", "This lead is no longer pending.");
  }
  await ref.update({ status: "dismissed", dismissedAt: Date.now() });
  return { success: true };
});

async function adminActor(uid) {
  const snap = await admin.firestore().collection("users").doc(uid).get();
  const data = snap.exists ? snap.data() : {};
  return { uid, name: data.name || "Admin" };
}

async function writeAgreementLog(db, driverId, before, after, actor) {
  await db.collection("driverPayAgreementLogs").add({
    driverId,
    before: before || null,
    after,
    at: Date.now(),
    adminUid: actor.uid,
    adminName: actor.name,
  });
}

exports.getDriverPayAgreement = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { driverId } = request.data || {};
  if (!driverId) throw new HttpsError("invalid-argument", "driverId is required.");
  const db = admin.firestore();
  const snap = await db.collection("driverPayAgreements").doc(driverId).get();
  const logsSnap = await db.collection("driverPayAgreementLogs").where("driverId", "==", driverId).limit(20).get();
  const logs = logsSnap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  return { agreement: snap.exists ? cleanAgreement(snap.data()) : cleanAgreement({}), logs };
});

exports.setDriverPayAgreement = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { driverId, agreement } = request.data || {};
  if (!driverId) throw new HttpsError("invalid-argument", "driverId is required.");
  const db = admin.firestore();
  const driverSnap = await db.collection("users").doc(driverId).get();
  if (!driverSnap.exists || driverSnap.data().role !== "driver") {
    throw new HttpsError("failed-precondition", "That user is not a driver.");
  }
  const cleaned = cleanAgreement(agreement);
  const ref = db.collection("driverPayAgreements").doc(driverId);
  const prev = await ref.get();
  const actor = await adminActor(request.auth.uid);
  await ref.set({ ...cleaned, driverId, updatedAt: Date.now(), updatedByUid: actor.uid, updatedByName: actor.name });
  await writeAgreementLog(db, driverId, prev.exists ? cleanAgreement(prev.data()) : null, cleaned, actor);
  return { agreement: cleaned };
});

exports.getCompanyPayDefault = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const db = admin.firestore();
  const snap = await db.collection("config").doc("driverPayDefault").get();
  const logsSnap = await db.collection("driverPayAgreementLogs").where("driverId", "==", "default").limit(20).get();
  const logs = logsSnap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  return { agreement: snap.exists ? cleanAgreement(snap.data()) : cleanAgreement({}), logs };
});

exports.setCompanyPayDefault = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const cleaned = cleanAgreement((request.data || {}).agreement);
  const db = admin.firestore();
  const ref = db.collection("config").doc("driverPayDefault");
  const prev = await ref.get();
  const actor = await adminActor(request.auth.uid);
  await ref.set({ ...cleaned, updatedAt: Date.now(), updatedByUid: actor.uid, updatedByName: actor.name });
  await writeAgreementLog(db, "default", prev.exists ? cleanAgreement(prev.data()) : null, cleaned, actor);
  return { agreement: cleaned };
});

exports.setAwbPayOverride = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId, awbIndex, amount, reason } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex)) {
    throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
  }
  const payAmount = Number(amount);
  if (!Number.isFinite(payAmount) || payAmount < 0) {
    throw new HttpsError("invalid-argument", "Enter a pay amount of zero or more.");
  }
  if (!String(reason || "").trim()) {
    throw new HttpsError("invalid-argument", "A reason is required.");
  }
  const db = admin.firestore();
  const reqSnap = await db.collection("tripRequests").doc(requestId).get();
  if (!reqSnap.exists) throw new HttpsError("not-found", "Trip request not found.");
  const req = reqSnap.data();
  const line = (req.awbLines || [])[awbIndex];
  if (!line) throw new HttpsError("not-found", "AWB line not found.");
  const payRef = db.collection("awbPay").doc(payDocId(requestId, awbIndex));
  const existing = await payRef.get();
  if (existing.exists && existing.data().locked === true) {
    throw new HttpsError("failed-precondition", "This trip's pay is locked. Add an adjustment instead.");
  }
  const actor = await adminActor(request.auth.uid);
  const override = {
    requestId,
    awbIndex,
    amount: Math.round(payAmount * 100) / 100,
    reason: String(reason).trim().slice(0, 500),
    byUid: actor.uid,
    byName: actor.name,
    at: Date.now(),
  };
  await db.collection("awbPayOverrides").doc(payDocId(requestId, awbIndex)).set(override);
  await db.collection("driverPayAudit").add({
    kind: "override",
    requestId,
    awbIndex,
    amount: override.amount,
    previousAmount: existing.exists ? existing.data().amount : null,
    reason: override.reason,
    adminUid: actor.uid,
    adminName: actor.name,
    at: override.at,
  });
  if (line.assignedDriverId) {
    await writeSnapshot(db, requestId, awbIndex, line.assignedDriverId, req, line);
  }
  return { amount: override.amount };
});

exports.adjustAwbPay = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const { requestId, awbIndex, amount, reason } = request.data || {};
  if (!requestId || !Number.isInteger(awbIndex)) {
    throw new HttpsError("invalid-argument", "requestId and awbIndex are required.");
  }
  const delta = Number(amount);
  if (!Number.isFinite(delta) || delta === 0) {
    throw new HttpsError("invalid-argument", "Enter a non-zero adjustment.");
  }
  if (!String(reason || "").trim()) {
    throw new HttpsError("invalid-argument", "A reason is required.");
  }
  const db = admin.firestore();
  const ref = db.collection("awbPay").doc(payDocId(requestId, awbIndex));
  const snap = await ref.get();
  if (!snap.exists || snap.data().locked !== true) {
    throw new HttpsError("failed-precondition", "Adjustments are only for completed trips.");
  }
  const actor = await adminActor(request.auth.uid);
  const adjustment = {
    amount: Math.round(delta * 100) / 100,
    reason: String(reason).trim().slice(0, 500),
    at: Date.now(),
    byUid: actor.uid,
    byName: actor.name,
  };
  await ref.update({ adjustment });
  await db.collection("driverPayAudit").add({
    kind: "adjustment",
    requestId,
    awbIndex,
    amount: adjustment.amount,
    previousAmount: snap.data().amount,
    reason: adjustment.reason,
    adminUid: actor.uid,
    adminName: actor.name,
    at: adjustment.at,
  });
  return { adjustment };
});

// Pull Kope's inbound AWBs every 15 minutes and open a Requested pickup for
// each one that still needs a truck and is not already on a trip. Off until
// an admin turns it on (config/kopeFeed.enabled). The key lives in Secret
// Manager, not in the repo.
exports.syncKopeInboundAwbs = onSchedule(
  {
    schedule: "every 15 minutes",
    timeZone: TIME_ZONE,
    secrets: [KOPE_FEED_API_KEY],
    timeoutSeconds: 300,
    memory: "512MiB",
    maxInstances: 1,
  },
  async () => {
    await runKopeSync({
      db: admin.firestore(),
      apiKey: KOPE_FEED_API_KEY.value(),
      now: Date.now(),
      prepare: async (db) => {
        await ensureAwbKeysBackfilled(db);
        await ensureTripAwbKeysBackfilled(db);
      },
    });
  }
);

exports.setKopeFeedEnabled = onCall({ invoker: "public" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  await requireAdmin(request.auth.uid);
  const enabled = !!(request.data && request.data.enabled === true);
  await admin.firestore().collection("config").doc("kopeFeed").set(
    { enabled, updatedAt: Date.now(), updatedBy: request.auth.uid },
    { merge: true }
  );
  return { enabled };
});

// End customers of Kope (IVI, Temu, …) see only AWBs whose feed client matches
// their account name. KOPE LOGISTICS itself reads its own trip requests, so
// this returns nothing for that account. No rates, notes, or emails.
exports.getMyAwbTracking = onCall({ invoker: "public", timeoutSeconds: 60 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");
  const db = admin.firestore();
  const userSnap = await db.collection("users").doc(request.auth.uid).get();
  const user = userSnap.data() || {};
  if (user.role !== "customer") throw new HttpsError("permission-denied", "Customers only.");
  const name = String(user.name || "");
  if (normalizeName(name).length < 3 || normalizeName(name) === normalizeName(BILLING_CLIENT_NAME)) {
    return { awbs: [] };
  }
  const snap = await db.collection("tripRequests").where("source", "==", KOPE_SOURCE).get();
  return { awbs: awbsForEndCustomer(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })), name) };
});
