import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";
import zlib from "node:zlib";
import type { CompanyView } from "@/lib/guias/company-profile";
import { faceAgent } from "@/lib/guias/face-agents";
import { renderGuiaPdf, type GuiaRecord } from "@/lib/guias/files";
import { sampleGuia, samplePrintOptions } from "@/lib/guias/templates";

const company: CompanyView = {
  agentKey: "ack",
  brandName: "ACK Freight",
  letterheadName: "ACK TEAM LLC",
  address: "6550 NW 97TH AVE, SUITE 220, DORAL, FL 33178, UNITED STATES",
  phone: "+1 (305) 915-3461",
  fax: "",
  opsEmail: "ops@ackfreight.com",
  contactName: "",
  contactTitle: "",
  termsUrl: "https://www.ackfreight.com/",
  tsaIacId: "",
  ccsfId: "",
  warehouseName: "",
  warehouseAddress: "",
  signerName: "Victor Abreu",
  signerTitle: "",
  logo: null,
  logoMime: null,
};

/** The text of the PDF, read from its page streams. PDFKit writes each run as hex inside TJ. */
function textOf(pdf: Buffer): string {
  const raw = pdf.toString("latin1");
  let text = "";
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = zlib.inflateSync(Buffer.from(match[1], "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const run of content.matchAll(/\[(.*?)\]\s*TJ/g)) {
      text += [...run[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((hex) => Buffer.from(hex[1], "hex").toString("latin1")).join("") + "\n";
    }
  }
  return text;
}

const options = { ...samplePrintOptions("team@ackfreight.com", "Team"), customerCopy: true };

test("an AWB with no agent picked prints ACK TEAM LLC in the agent box", async () => {
  const text = textOf(await renderGuiaPdf("awb", sampleGuia(), company, options));
  assert.match(text, /ACK TEAM LLC/);
  assert.doesNotMatch(text, /KOPE LOGISTICS/);
});

test("an AWB with Kope picked prints its name, address and contact", async () => {
  const pdf = await renderGuiaPdf("awb", { ...sampleGuia(), faceAgent: "kope" } as GuiaRecord, company, options);
  if (process.env.FACE_AGENT_PDF) writeFileSync(process.env.FACE_AGENT_PDF, pdf);
  const text = textOf(pdf);
  assert.match(text, /KOPE LOGISTICS INC\./);
  assert.match(text, /6550 NW 97TH AVE, SUITE 220, DORAL, FL 33178,/);
  assert.match(text, /Contact: LEVY MARTINEZ/);
});

test("an unknown key falls back to ACK", () => {
  assert.equal(faceAgent("other"), null);
  assert.equal(faceAgent(null), null);
});
