import { awbChoiceLabel, type AwbChoice } from "@/lib/guias/awb-choice";
import { prisma } from "@/lib/db";

/** The AWBs a new pickup or warehouse receipt can be added to: the ones not marked completed, newest first. */
export async function loadOpenAwbs(limit = 200): Promise<AwbChoice[]> {
  const rows = await prisma.airWaybillDocument.findMany({
    where: { product: "guia", agentKey: "ack", completedAt: null },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { id: true, awb: true, clientLabel: true, destination: true, createdAt: true },
  });
  return rows.map((row) => ({ id: row.id, label: awbChoiceLabel(row) }));
}
