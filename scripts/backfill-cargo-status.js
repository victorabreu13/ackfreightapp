// Idempotent backfill: AWBs whose driver already picked them up, or whose trip
// is completed or invoiced, stop showing "Ready for pick up".
//
//   GOOGLE_APPLICATION_CREDENTIALS=... node scripts/backfill-cargo-status.js
//
// A second run updates nothing. The live Cloud Function writes the same patch
// when a trip changes, so this is only for trips that finished before deploy.

const path = require("path");
const admin = require(path.join(__dirname, "../functions/node_modules/firebase-admin"));
const { cargoFollowPatch } = require("../functions/cargoStatus");

async function main() {
  if (!admin.apps.length) admin.initializeApp();
  const db = admin.firestore();
  const snap = await db.collection("tripRequests").get();
  let updated = 0;
  for (const doc of snap.docs) {
    const patch = cargoFollowPatch(doc.data());
    const keys = Object.keys(patch);
    if (keys.length === 0) continue;
    const update = {};
    for (const key of keys) update[`cargoStatus.${key}`] = patch[key];
    await doc.ref.update(update);
    updated += 1;
  }
  console.log(`Scanned ${snap.size} trip requests, updated ${updated}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
