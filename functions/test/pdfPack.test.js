const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { PDFDocument } = require("pdf-lib");
const {
  groupDocuments,
  packPdfParts,
  partFileName,
  selectTripDocuments,
} = require("../pdfPack");

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function pdfWithSize(width, pages = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([width, 300]);
  return Buffer.from(await doc.save());
}

function file(name) {
  return { url: "https://firebasestorage.googleapis.com/v0/b/b/o/" + name, name };
}

function trip(id, lines, fees = []) {
  return { id, awbLines: lines, importFeeFiles: fees };
}

function line(awb, extra = {}) {
  return { awbNumber: awb, awbFile: null, loaFile: null, doFile: null, ...extra };
}

describe("one PDF from trip documents", () => {
  it("keeps trip order, then each AWB's documents together", () => {
    const requests = [
      trip("t2", [
        line("222", { awbFile: file("a2.pdf"), loaFile: file("l2.pdf"), doFile: file("d2.pdf") }),
      ]),
      trip("t1", [
        line("111", { doFile: file("d1.pdf"), awbFile: file("a1.pdf") }),
        line("112", { loaFile: file("l1.pdf") }),
      ], [file("fee.pdf")]),
    ];
    const docs = selectTripDocuments(requests, { slots: ["awb", "loa", "do", "fee"] });
    assert.deepEqual(
      docs.map((doc) => `${doc.requestId}:${doc.awbNumber}:${doc.slot}`),
      ["t2:222:awb", "t2:222:loa", "t2:222:do", "t1:111:awb", "t1:111:do", "t1:112:loa", "t1:Import Fee 1F:fee"]
    );
    const groups = groupDocuments(docs);
    assert.deepEqual(groups.map((group) => group.docs.map((doc) => doc.slot)), [
      ["awb", "loa", "do"],
      ["awb", "do"],
      ["loa"],
      ["fee"],
    ]);
  });

  it("includes only the chosen document types", () => {
    const requests = [
      trip("t1", [line("111", { awbFile: file("a.pdf"), loaFile: file("l.pdf"), doFile: file("d.pdf") })], [file("fee.pdf")]),
    ];
    assert.deepEqual(
      selectTripDocuments(requests, { slots: ["awb"] }).map((doc) => doc.slot),
      ["awb"]
    );
    assert.deepEqual(
      selectTripDocuments(requests, { slots: ["loa", "do"] }).map((doc) => doc.slot),
      ["loa", "do"]
    );
  });

  it("honors ticked documents inside the chosen types", () => {
    const requests = [
      trip("t1", [
        line("111", { awbFile: file("a.pdf"), loaFile: file("l.pdf") }),
        line("222", { awbFile: file("b.pdf") }),
      ]),
    ];
    const docs = selectTripDocuments(requests, {
      slots: ["awb", "loa"],
      itemsByRequest: { t1: [{ awbIndex: 1, slot: "awb" }] },
    });
    assert.deepEqual(docs.map((doc) => doc.name), ["b.pdf"]);
  });

  it("merges pages in AWB order and lists files it cannot convert", async () => {
    const first = await pdfWithSize(200);
    const second = await pdfWithSize(240);
    const packed = await packPdfParts([
      { key: "a", docs: [{ name: "awb.pdf", bytes: first, groupKey: "a", slot: "awb" }, { name: "note.txt", bytes: Buffer.from("hello"), groupKey: "a", slot: "loa" }] },
      { key: "b", docs: [{ name: "photo.png", bytes: PNG, groupKey: "b", slot: "awb" }, { name: "do.pdf", bytes: second, groupKey: "b", slot: "do" }] },
    ]);
    assert.equal(packed.parts.length, 1);
    assert.equal(packed.skipped.length, 1);
    assert.equal(packed.skipped[0].name, "note.txt");
    const pdf = await PDFDocument.load(packed.parts[0]);
    assert.equal(pdf.getPageCount(), 3);
    assert.equal(pdf.getPage(0).getWidth(), 200);
    assert.equal(pdf.getPage(1).getWidth(), 612);
    assert.equal(pdf.getPage(2).getWidth(), 240);
  });

  it("splits into parts under the limit without breaking an AWB across parts", async () => {
    const a = await pdfWithSize(210, 4);
    const b = await pdfWithSize(220, 4);
    const c = await pdfWithSize(230, 4);
    const one = (await packPdfParts([{ key: "a", docs: [{ name: "a.pdf", bytes: a, groupKey: "a", slot: "awb" }] }])).parts[0];
    const two = (await packPdfParts([
      { key: "a", docs: [{ name: "a.pdf", bytes: a, groupKey: "a", slot: "awb" }] },
      { key: "b", docs: [{ name: "b.pdf", bytes: b, groupKey: "b", slot: "awb" }] },
    ])).parts[0];
    const limit = one.length + 40;
    assert.ok(two.length >= limit);
    const packed = await packPdfParts(
      [
        { key: "a", docs: [{ name: "a.pdf", bytes: a, groupKey: "a", slot: "awb" }] },
        { key: "b", docs: [{ name: "b.pdf", bytes: b, groupKey: "b", slot: "awb" }] },
        { key: "c", docs: [{ name: "c.pdf", bytes: c, groupKey: "c", slot: "awb" }] },
      ],
      { limit }
    );
    assert.ok(packed.parts.length >= 2);
    for (const part of packed.parts) assert.ok(part.length < limit);
    const widths = [];
    for (const part of packed.parts) {
      const pdf = await PDFDocument.load(part);
      const partWidths = [];
      for (let i = 0; i < pdf.getPageCount(); i++) partWidths.push(pdf.getPage(i).getWidth());
      widths.push(partWidths);
    }
    assert.deepEqual(widths.flat(), [210, 210, 210, 210, 220, 220, 220, 220, 230, 230, 230, 230]);
    // An AWB's pages stay in one part: a part never starts or ends mid-AWB.
    for (const part of widths) {
      assert.equal(part.length % 4, 0);
      assert.ok(part.every((width) => width === part[0]));
    }
    assert.equal(partFileName("KOPE", 0, 2), "KOPE_parte1.pdf");
    assert.equal(partFileName("KOPE", 1, 1), "KOPE.pdf");
  });

  it("splits one AWB only when that AWB alone is over the limit", async () => {
    const bytes = await pdfWithSize(200, 6);
    const whole = (await packPdfParts([{ key: "solo", docs: [{ name: "big.pdf", bytes, groupKey: "solo", slot: "awb" }] }])).parts[0];
    const packed = await packPdfParts(
      [{ key: "solo", docs: [{ name: "big.pdf", bytes, groupKey: "solo", slot: "awb" }] }],
      { limit: Math.floor(whole.length * 0.7) }
    );
    assert.ok(packed.parts.length >= 2);
    let pages = 0;
    for (const part of packed.parts) {
      const loaded = await PDFDocument.load(part);
      assert.ok(part.length < Math.floor(whole.length * 0.7) || loaded.getPageCount() === 1);
      pages += loaded.getPageCount();
    }
    assert.equal(pages, 6);
  });
});
