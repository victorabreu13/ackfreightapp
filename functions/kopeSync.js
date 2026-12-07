// Scheduled pull of Kope's inbound AWB feed. kopeFeed.js decides what to write;
// this file talks to Firestore and the feed. The API key is passed in and is
// never written to a document or a log line.

const { logger } = require("firebase-functions");
const { matchCustomer } = require("./guiasIntake");
const { awbKey } = require("./awbLogic");
const {
  BILLING_CLIENT_NAME,
  SOURCE,
  fetchKopeFeed,
  lineKeys,
  parseFeedItem,
  planKopeSync,
  requestIsUntouched,
  sinceParam,
} = require("./kopeFeed");

const LOCK_MS = 12 * 60 * 1000;

function skipError(reason) {
  const err = new Error(reason);
  err.code = "kope-skip";
  return err;
}

function runRow(partial) {
  return {
    at: partial.at,
    ok: partial.ok === true,
    disabled: partial.disabled === true,
    locked: partial.locked === true,
    created: partial.created || 0,
    updated: partial.updated || 0,
    skipped: partial.skipped || 0,
    requestsCreated: partial.requestsCreated || 0,
    feedCount: partial.feedCount || 0,
    reasons: partial.reasons || {},
    skippedExamples: Array.isArray(partial.skippedExamples) ? partial.skippedExamples.slice(0, 30) : [],
    error: partial.error ? String(partial.error).slice(0, 500) : null,
    generatedAt: partial.generatedAt || null,
  };
}

async function writeRun(db, configRef, partial) {
  const row = runRow(partial);
  await db.collection("kopeFeedRuns").add(row);
  await configRef.set({ lastRun: row }, { merge: true });
  return row;
}

async function markersFor(db, keys) {
  const markers = [];
  const unique = [...new Set(keys.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 100) {
    const refs = unique.slice(i, i + 100).map((key) => db.collection("kopeAwbs").doc(key));
    if (refs.length === 0) continue;
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (!snap.exists) continue;
      markers.push({ awbKey: snap.id, ...snap.data() });
    }
  }
  return markers;
}

async function loadExisting(db, feedItems) {
  const keys = [];
  for (const raw of feedItems) {
    const parsed = parseFeedItem(raw);
    if (parsed.ok) keys.push(parsed.item.awbKey);
  }
  const requests = new Map();
  const openSnap = await db.collection("tripRequests").where("source", "==", SOURCE).get();
  for (const doc of openSnap.docs) requests.set(doc.id, { id: doc.id, ...doc.data() });

  const logged = [];
  for (let i = 0; i < keys.length; i += 15) {
    const slice = keys.slice(i, i + 15);
    await Promise.all(
      slice.map(async (key) => {
        const [reqSnap, tripSnap] = await Promise.all([
          db.collection("tripRequests").where("awbKeys", "array-contains", key).get(),
          db.collection("trips").where("awbKeys", "array-contains", key).limit(1).get(),
        ]);
        for (const doc of reqSnap.docs) requests.set(doc.id, { id: doc.id, ...doc.data() });
        if (!tripSnap.empty) logged.push(key);
      })
    );
  }

  const markerKeys = [...keys];
  for (const req of requests.values()) {
    if (req.source !== SOURCE) continue;
    for (const key of lineKeys(req)) markerKeys.push(key);
  }
  return {
    requests: [...requests.values()],
    markers: await markersFor(db, markerKeys),
    loggedAwbKeys: logged,
  };
}

async function commitCreate(db, action, now) {
  const ref = db.collection("tripRequests").doc();
  const keys = (action.request.awbLines || []).map((line) => awbKey(line.awbNumber)).filter(Boolean);
  await db.runTransaction(async (tx) => {
    for (const key of keys) {
      const reqSnap = await tx.get(db.collection("tripRequests").where("awbKeys", "array-contains", key).limit(10));
      const taken = reqSnap.docs.some((doc) => {
        const data = doc.data();
        return data.status !== "cancelled" && (data.awbLines || []).some((line) => awbKey(line.awbNumber) === key);
      });
      if (taken) throw skipError("already_on_request");
      const tripSnap = await tx.get(db.collection("trips").where("awbKeys", "array-contains", key).limit(1));
      if (!tripSnap.empty) throw skipError("already_logged");
      const marker = await tx.get(db.collection("kopeAwbs").doc(key));
      if (marker.exists) throw skipError("already_imported");
    }
    tx.set(ref, action.request);
    for (const marker of action.markers) {
      tx.set(db.collection("kopeAwbs").doc(marker.awbKey), {
        ...marker,
        requestId: ref.id,
        createdAt: now,
        updatedAt: now,
      });
    }
  });
  return ref.id;
}

async function commitUpdate(db, action) {
  const ref = db.collection("tripRequests").doc(action.requestId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw skipError("missing");
    const fresh = { id: snap.id, ...snap.data() };
    const keys = lineKeys(fresh);
    const markersByKey = new Map();
    for (const key of keys) {
      const markerSnap = await tx.get(db.collection("kopeAwbs").doc(key));
      if (markerSnap.exists) markersByKey.set(key, { awbKey: key, ...markerSnap.data() });
    }
    if (keys.slice().sort().join(",") !== action.baseKeys) throw skipError("assigned_or_edited");
    if (!requestIsUntouched(fresh, markersByKey)) throw skipError("assigned_or_edited");
    for (const marker of action.markers) {
      if (markersByKey.has(marker.awbKey)) continue;
      const extra = await tx.get(db.collection("kopeAwbs").doc(marker.awbKey));
      if (extra.exists && extra.data().requestId && extra.data().requestId !== action.requestId) {
        throw skipError("already_imported");
      }
    }
    tx.update(ref, action.patch);
    for (const marker of action.markers) {
      const prev = markersByKey.get(marker.awbKey);
      tx.set(db.collection("kopeAwbs").doc(marker.awbKey), {
        ...marker,
        requestId: action.requestId,
        createdAt: (prev && prev.createdAt) || marker.createdAt || marker.updatedAt,
      });
    }
  });
}

async function runKopeSync({ db, apiKey, now = Date.now(), prepare, fetchImpl }) {
  const configRef = db.collection("config").doc("kopeFeed");
  const lockRef = db.collection("config").doc("kopeFeedLock");
  const gotLock = await db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const at = snap.exists ? Number(snap.data().at) || 0 : 0;
    if (at && now - at < LOCK_MS) return false;
    tx.set(lockRef, { at: now }, { merge: true });
    return true;
  });
  if (!gotLock) {
    const row = await writeRun(db, configRef, {
      at: now,
      ok: true,
      locked: true,
      error: "Another sync is still running.",
    });
    return row;
  }

  try {
    const configSnap = await configRef.get();
    const config = configSnap.exists ? configSnap.data() : {};
    if (config.enabled !== true) {
      return await writeRun(db, configRef, { at: now, ok: true, disabled: true });
    }
    if (prepare) await prepare(db);

    const since = sinceParam(config.since);
    let feed = await fetchKopeFeed({ apiKey, since, fetchImpl });
    if (!feed.ok && feed.status === 400 && since) {
      feed = await fetchKopeFeed({ apiKey, since: "", fetchImpl });
    }
    if (!feed.ok) {
      logger.error("Kope feed request failed", { status: feed.status, error: feed.error });
      return await writeRun(db, configRef, { at: now, ok: false, error: feed.error });
    }

    const customerSnap = await db.collection("users").where("role", "==", "customer").get();
    const match = matchCustomer(
      customerSnap.docs.map((doc) => ({ id: doc.id, data: doc.data() })),
      { name: BILLING_CLIENT_NAME, email: "" }
    );
    const customer = match.ok
      ? {
          id: match.customer.id,
          name: match.customer.data.name || BILLING_CLIENT_NAME,
          email: match.customer.data.email || "",
        }
      : null;

    const existing = await loadExisting(db, feed.data);
    const plan = planKopeSync({
      items: feed.data,
      requests: existing.requests,
      markers: existing.markers,
      loggedAwbKeys: existing.loggedAwbKeys,
      customer,
      now,
    });

    let created = plan.counts.created;
    let updated = plan.counts.updated;
    let skipped = plan.counts.skipped;
    let requestsCreated = 0;
    const reasons = { ...plan.reasons };
    let fatal = null;

    try {
      for (const action of plan.creates) {
        try {
          await commitCreate(db, action, now);
          requestsCreated += 1;
        } catch (err) {
          if (err && err.code === "kope-skip") {
            const n = (action.request.awbLines || []).length;
            created -= n;
            skipped += n;
            reasons[err.message] = (reasons[err.message] || 0) + n;
            continue;
          }
          throw err;
        }
      }
      for (const action of plan.updates) {
        try {
          await commitUpdate(db, action);
        } catch (err) {
          if (err && err.code === "kope-skip") {
            const stats = action.stats || { updated: 0, created: 0 };
            updated -= stats.updated;
            created -= stats.created;
            skipped += stats.updated + stats.created;
            reasons.assigned_or_edited = (reasons.assigned_or_edited || 0) + stats.updated + stats.created;
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      fatal = err;
      logger.error("Kope sync write failed", err);
    }

    const noCustomer = Boolean(reasons.no_customer);
    const error = fatal
      ? String(fatal.message || fatal)
      : noCustomer
        ? `No customer named ${BILLING_CLIENT_NAME}${match.reason ? ` (${match.reason})` : ""}. Create that customer account, then the next sync will import.`
        : null;
    const row = await writeRun(db, configRef, {
      at: now,
      ok: !fatal,
      created: Math.max(0, created),
      updated: Math.max(0, updated),
      skipped: Math.max(0, skipped),
      requestsCreated,
      feedCount: feed.count,
      reasons,
      skippedExamples: plan.skipped,
      error,
      generatedAt: feed.generatedAt || null,
    });
    if (!fatal && !noCustomer && feed.generatedAt) {
      await configRef.set({ since: feed.generatedAt }, { merge: true });
    }
    logger.info("Kope sync finished", {
      created: row.created,
      updated: row.updated,
      skipped: row.skipped,
      requestsCreated: row.requestsCreated,
      ok: row.ok,
    });
    return row;
  } catch (err) {
    logger.error("Kope sync failed", err);
    return await writeRun(db, configRef, {
      at: now,
      ok: false,
      error: String(err && err.message ? err.message : err),
    });
  } finally {
    await lockRef.set({ at: 0 }, { merge: true });
  }
}

module.exports = { runKopeSync };
