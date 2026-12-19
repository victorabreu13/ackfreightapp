import { NextResponse } from "next/server";
import { canReadGuias, guiaWhere } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { loadCompany } from "@/lib/guias/company";
import { guiaAwbFolder, publishRenderedPdf } from "@/lib/guias/document-log";
import { downloadDriveFile } from "@/lib/guias/drive";
import { packKinds } from "@/lib/guias/guia-pack";
import { UPLOAD_KIND } from "@/lib/guias/upload-rules";
import { printMoment } from "@/lib/awb/issue-date";
import { GUIA_FILE_KINDS, guiaFileName, renderGuiaPdf, type GuiaFileKind, type GuiaPrintOptions, type GuiaRecord } from "@/lib/guias/files";
import type { CompanyView } from "@/lib/guias/company-profile";
import { draftPrintPage } from "@/lib/guias/draft-print-page";
import { guiaBillToName } from "@/lib/guias/guia-client";
import { pickupNumberForGuia, pickupReferenceForGuia } from "@/lib/guias/pickup-number";
import { pickupDocument } from "@/lib/guias/awb-choice";
import { pickupNumber } from "@/lib/guias/wr";
import { zipStored } from "@/lib/guias/zip";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user || !canReadGuias(user)) return NextResponse.json({ error: "Team only." }, { status: 401 });
  const { id } = await context.params;
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind") ?? "";
  const draft = params.get("draft") === "1" && (kind === "awb" || kind === "labels" || kind === "folder-label");
  const labelAwb = (params.get("awb") ?? "").replace(/[^0-9-]/g, "");
  const stored = await prisma.airWaybillDocument.findFirst({
    where: { id, ...guiaWhere(user) },
    include: { lines: { orderBy: { sortOrder: "asc" } }, agent: true, guiaClient: true, _count: { select: { houses: true } } },
  });
  if (!stored || stored.product !== "guia" || stored.agentKey !== "ack") {
    return NextResponse.json({ error: "AWB not found." }, { status: 404 });
  }
  // An AWB with several pickups prints the order of the pickup asked for: its PU number and its own data.
  const pickupId = kind === "pickup" ? (params.get("pickupId") ?? "").trim() : "";
  const chosenPickup = pickupId ? await prisma.pickupRequest.findFirst({ where: { id: pickupId, guiaId: stored.id } }) : null;
  const severalPickups = chosenPickup ? (await prisma.pickupRequest.count({ where: { guiaId: stored.id } })) > 1 : false;
  const document = chosenPickup && severalPickups ? pickupDocument(stored, chosenPickup) : stored;
  const company = await loadCompany("ack").catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown issuing company";
    return message;
  });
  if (typeof company === "string") return NextResponse.json({ error: company }, { status: 400 });
  const master = "";
  // The pickup order prints the PU number of its pickup request.
  const pickupNo = kind === "pickup" && !draft ? (chosenPickup ? pickupNumber(chosenPickup.seq) : await pickupNumberForGuia(document, user.email)) : "";
  const referenceAwb = kind === "pickup" ? (chosenPickup ? chosenPickup.referenceAwb : await pickupReferenceForGuia(document.id)) : null;
  const printOptions = (masterLabel = false): GuiaPrintOptions => ({
    email: user.email,
    name: user.name,
    trucker: params.get("trucker") ?? document.truckerName,
    pickupTrucker: params.get("pickupTrucker") ?? document.pickupTruckerName,
    truckerPhone: params.get("truckerPhone") ?? document.truckerPhone,
    seal: params.get("seal") ?? document.seal,
    driver: params.get("driver") ?? document.driverName,
    pickupNumber: pickupNo,
    referenceAwb,
    masterLabel,
    draft,
    labelAwb,
    // An AWB dated ahead (documents prepared for tomorrow) prints that day on the documents that print the download day.
    now: printMoment(document.executedOn),
  });
  if (kind === "all") {
    const packed = await packGuia(document, company, printOptions, master, user.email);
    const zipName = `AWB ${document.awb.trim() || "DRAFT"} documentos.zip`;
    return new NextResponse(new Uint8Array(packed), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${zipName}"`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  if (!GUIA_FILE_KINDS.includes(kind as GuiaFileKind)) {
    return NextResponse.json({ error: "Unknown document." }, { status: 400 });
  }
  try {
    const masterLabel = params.get("master") === "1";
    const pdf = await renderGuiaPdf(kind as GuiaFileKind, document, company, printOptions(masterLabel));
    const base = guiaFileName(kind as GuiaFileKind, (kind === "labels" || kind === "folder-label") && document.status !== "issued" ? labelAwb || document.awb : document.awb, master, { masterLabel });
    const fileName = draft ? `DRAFT ${base}` : base;
    // A draft print is not a final document, so it is not saved to Documentos or Drive.
    if (!draft) await recordPdf(document, kind, fileName, pdf, user.email);
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${params.get("download") === "1" ? "attachment" : "inline"}; filename="${fileName}"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
    const message = error instanceof Error ? error.message : "Could not render that document.";
    const code = Number.isFinite(status) ? status : 500;
    if (code === 409 && (kind === "awb" || kind === "labels")) {
      return new NextResponse(draftPrintPage(id), {
        status: 409,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" },
      });
    }
    return NextResponse.json({ error: message }, { status: code });
  }
}

async function recordPdf(document: GuiaRecord, kind: string, fileName: string, bytes: Buffer, email: string) {
  try {
    await publishRenderedPdf({
      guiaId: document.id,
      client: guiaBillToName(document) || "No client",
      awb: guiaAwbFolder(document.awb, document.id),
      company: document.agentKey,
      kind,
      fileName,
      bytes,
      generatedBy: email,
    });
  } catch (logError) {
    console.error("guia document log", logError);
  }
}

async function packGuia(
  document: GuiaRecord,
  company: CompanyView,
  printOptions: (masterLabel?: boolean) => GuiaPrintOptions,
  master: string,
  email: string,
): Promise<Buffer> {
  const files: Array<{ name: string; data: Buffer }> = [];
  const errors: string[] = [];
  // The documents this AWB carries: its aircraft's TSA, the CCSF and CCSP only when screened. The checklist, the
  // labels and the pickup order are not in the zip.
  for (const item of packKinds(document)) {
    try {
      const pdf = await renderGuiaPdf(item, document, company, printOptions(false));
      const fileName = guiaFileName(item, document.awb, master);
      files.push({ name: fileName, data: pdf });
      await recordPdf(document, item, fileName, pdf, email);
    } catch (error) {
      errors.push(`${item}: ${error instanceof Error ? error.message : "Could not render that document."}`);
    }
  }
  if (master) {
    try {
      const pdf = await renderGuiaPdf("labels", document, company, printOptions(true));
      const fileName = guiaFileName("labels", document.awb, master, { masterLabel: true });
      files.push({ name: fileName, data: pdf });
      await recordPdf(document, "labels", fileName, pdf, email);
    } catch (error) {
      errors.push(`master labels: ${error instanceof Error ? error.message : "Could not render that document."}`);
    }
  }
  // What the team uploaded for this AWB goes in too: the signed DGD and the invoices or manifests.
  const uploads = await prisma.guiaDocument.findMany({
    where: { guiaId: document.id, kind: UPLOAD_KIND, source: "upload" },
    orderBy: { generatedAt: "asc" },
    include: { file: true },
  });
  const taken = new Set(files.map((file) => file.name));
  for (const upload of uploads) {
    try {
      const data = upload.file ? Buffer.from(upload.file.bytes) : upload.driveFileId ? await downloadDriveFile({ fileId: upload.driveFileId }) : null;
      if (!data) continue;
      let name = upload.fileName;
      for (let copy = 2; taken.has(name); copy += 1) name = upload.fileName.replace(/(\.[^.]*)?$/, ` (${copy})$1`);
      taken.add(name);
      files.push({ name, data });
    } catch (error) {
      errors.push(`${upload.fileName}: ${error instanceof Error ? error.message : "Could not read that file."}`);
    }
  }
  if (errors.length) files.push({ name: "ERRORS.txt", data: Buffer.from(`${errors.join("\n")}\n`, "utf8") });
  return zipStored(files);
}
