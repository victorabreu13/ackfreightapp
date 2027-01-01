// Builds one PDF (or QuickBooks-sized parts) from trip documents.
// Pure: no Firebase. Callers download the bytes and pass them in.

const { PDFDocument } = require("pdf-lib");
const { mergeToPdf, sniff } = require("./mergeDocs");

/** QuickBooks attachment limit. Parts stay strictly under this. */
const QB_LIMIT_BYTES = 20 * 1024 * 1024;

const SLOT_ORDER = ["awb", "loa", "do", "fee"];

const SLOT_LABELS = {
  awb: "AWB",
  loa: "Letter of Authorization",
  do: "Delivery Order",
  fee: "Import Fee",
};

function normalizeSlots(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return [...SLOT_ORDER];
  const wanted = new Set(slots.filter((slot) => SLOT_ORDER.includes(slot)));
  return SLOT_ORDER.filter((slot) => wanted.has(slot));
}

/**
 * Documents of several trips, in the order the trips were given, then each
 * trip's AWBs in line order, then that trip's import-fee files. `slots` keeps
 * only those document types. `itemsByRequest` optionally keeps only the
 * ticked { awbIndex, slot } pairs of that request.
 */
function selectTripDocuments(requests, { slots, itemsByRequest } = {}) {
  const wantedSlots = new Set(normalizeSlots(slots));
  const out = [];
  for (const request of requests || []) {
    const items = itemsByRequest && request.id ? itemsByRequest[request.id] : null;
    const chosen = Array.isArray(items) && items.length > 0 ? items : null;
    const wanted = (awbIndex, slot) =>
      wantedSlots.has(slot) && (!chosen || chosen.some((item) => item && item.awbIndex === awbIndex && item.slot === slot));
    (request.awbLines || []).forEach((line, awbIndex) => {
      for (const slot of ["awb", "loa", "do"]) {
        const field = slot === "awb" ? "awbFile" : slot === "loa" ? "loaFile" : "doFile";
        const file = line && line[field];
        if (!file || !wanted(awbIndex, slot)) continue;
        out.push({
          requestId: request.id,
          awbIndex,
          slot,
          label: SLOT_LABELS[slot],
          awbNumber: String(line.awbNumber || `AWB ${awbIndex + 1}`),
          name: String(file.name || "document"),
          groupKey: `${request.id || "trip"}:${awbIndex}`,
        });
      }
    });
    (request.importFeeFiles || []).forEach((file, feeIndex) => {
      if (!file || !wanted(feeIndex, "fee")) return;
      out.push({
        requestId: request.id,
        awbIndex: feeIndex,
        slot: "fee",
        label: SLOT_LABELS.fee,
        awbNumber: "Import Fee 1F",
        name: String(file.name || "import-fee"),
        groupKey: `${request.id || "trip"}:fee:${feeIndex}`,
      });
    });
  }
  return out;
}

/** Consecutive documents that belong to the same AWB (or one import-fee file). */
function groupDocuments(docs) {
  const groups = [];
  for (const doc of docs || []) {
    const last = groups[groups.length - 1];
    if (last && last.key === doc.groupKey) last.docs.push(doc);
    else groups.push({ key: doc.groupKey, awbNumber: doc.awbNumber, docs: [doc] });
  }
  return groups;
}

async function compressImage(buf, { maxEdge, quality }) {
  let sharp;
  try {
    sharp = require("sharp");
  } catch (err) {
    return buf;
  }
  const kind = sniff(buf);
  if (kind !== "png" && kind !== "jpg") return buf;
  try {
    const image = sharp(buf, { failOn: "none" }).rotate().resize({
      width: maxEdge,
      height: maxEdge,
      fit: "inside",
      withoutEnlargement: true,
    });
    // Photos shrink more as JPEG. A PNG that is already small stays PNG.
    if (kind === "jpg" || buf.length > 200 * 1024) return await image.jpeg({ quality, mozjpeg: true }).toBuffer();
    return await image.png({ compressionLevel: 9 }).toBuffer();
  } catch (err) {
    return buf;
  }
}

async function prepareBytes(buf, compress) {
  if (!compress) return buf;
  return compressImage(buf, compress);
}

async function mergeDocBytes(docs, compress) {
  const buffers = [];
  const skipped = [];
  for (const doc of docs) {
    const bytes = await prepareBytes(doc.bytes, compress);
    const kind = sniff(bytes);
    if (!kind) {
      skipped.push(doc);
      continue;
    }
    buffers.push({ doc, bytes });
  }
  const merged = await mergeToPdf(buffers.map((item) => item.bytes));
  // mergeToPdf counts damaged files too. Name every file that did not add a page
  // by re-checking which inputs were printable; damaged ones are listed here.
  if (merged.skipped > 0) {
    for (const item of buffers) {
      const one = await mergeToPdf([item.bytes]);
      if (one.pages === 0) skipped.push(item.doc);
    }
  }
  return { bytes: Buffer.from(merged.bytes), pages: merged.pages, skipped };
}

async function splitPdfBySize(bytes, limit) {
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const parts = [];
  let current = await PDFDocument.create();
  for (const index of src.getPageIndices()) {
    const [page] = await current.copyPages(src, [index]);
    current.addPage(page);
    const saved = Buffer.from(await current.save());
    if (saved.length >= limit && current.getPageCount() > 1) {
      const kept = await PDFDocument.create();
      const keepCount = current.getPageCount() - 1;
      const pages = await kept.copyPages(current, Array.from({ length: keepCount }, (_, i) => i));
      pages.forEach((p) => kept.addPage(p));
      parts.push(Buffer.from(await kept.save()));
      current = await PDFDocument.create();
      const [again] = await current.copyPages(src, [index]);
      current.addPage(again);
    }
  }
  if (current.getPageCount() > 0) parts.push(Buffer.from(await current.save()));
  return parts;
}

async function mergePdfBuffers(buffers) {
  const out = await PDFDocument.create();
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf, { ignoreEncryption: true });
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((page) => out.addPage(page));
  }
  return Buffer.from(await out.save());
}

/**
 * groups: [{ key, docs: [{ name, bytes, ... }] }]
 * Returns PDF parts under `limit`, keeping each group together unless that
 * group alone is still over the limit after compression.
 */
async function packPdfParts(groups, { limit = QB_LIMIT_BYTES } = {}) {
  const skipped = [];
  const built = [];
  let compressed = false;

  async function buildGroup(group, compress) {
    const merged = await mergeDocBytes(group.docs, compress);
    skipped.push(...merged.skipped);
    return merged;
  }

  for (const group of groups || []) {
    let merged = await buildGroup(group, null);
    if (merged.pages === 0) continue;
    if (merged.bytes.length >= limit) {
      compressed = true;
      const tighter = await buildGroup(group, { maxEdge: 1600, quality: 68 });
      if (tighter.pages > 0 && tighter.bytes.length < merged.bytes.length) merged = tighter;
    }
    if (merged.bytes.length >= limit) {
      compressed = true;
      const tighter = await buildGroup(group, { maxEdge: 1100, quality: 52 });
      if (tighter.pages > 0 && tighter.bytes.length < merged.bytes.length) merged = tighter;
    }
    built.push({ key: group.key, bytes: merged.bytes, pages: merged.pages });
  }

  // The first pass records skipped files once per compression attempt. Keep
  // the first mention of each file.
  const seen = new Set();
  const skippedOnce = [];
  for (const doc of skipped) {
    const id = `${doc.groupKey || ""}:${doc.slot || ""}:${doc.name || ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    skippedOnce.push(doc);
  }

  const parts = [];
  let current = [];
  async function flush() {
    if (current.length === 0) return;
    parts.push(await mergePdfBuffers(current.map((item) => item.bytes)));
    current = [];
  }

  for (const group of built) {
    if (group.bytes.length >= limit) {
      await flush();
      const pieces = await splitPdfBySize(group.bytes, limit);
      parts.push(...pieces);
      continue;
    }
    const trial = current.length === 0 ? group.bytes : await mergePdfBuffers([...current.map((item) => item.bytes), group.bytes]);
    if (trial.length >= limit && current.length > 0) {
      await flush();
      current.push(group);
    } else {
      current.push(group);
    }
  }
  await flush();

  return {
    parts,
    skipped: skippedOnce,
    compressed,
    pages: built.reduce((sum, group) => sum + group.pages, 0),
  };
}

function partFileName(base, index, total) {
  const stem = String(base || "documents").replace(/\.pdf$/i, "");
  if (total <= 1) return `${stem}.pdf`;
  return `${stem}_parte${index + 1}.pdf`;
}

module.exports = {
  QB_LIMIT_BYTES,
  SLOT_ORDER,
  SLOT_LABELS,
  normalizeSlots,
  selectTripDocuments,
  groupDocuments,
  packPdfParts,
  partFileName,
  splitPdfBySize,
};
