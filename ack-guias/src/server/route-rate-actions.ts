"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/db";

function text(value: FormDataEntryValue | null): string {
  return String(value ?? "").trim();
}

function back(message: string, kind: "notice" | "error" = "notice"): never {
  redirect(`/guias/rates?${kind}=${encodeURIComponent(message)}`);
}

/** Saves the freight rate of one client on one route, and the flat charges of that client. */
export async function saveClientRouteRate(formData: FormData) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canViewFinance(user)) redirect("/guias?error=Rates%20is%20only%20for%20the%20accounting");
  const clientId = text(formData.get("clientId"));
  const origin = text(formData.get("origin")).toUpperCase();
  const dest = text(formData.get("dest")).toUpperCase();
  const rate = Number(text(formData.get("ratePerKg")).replace(/,/g, ""));
  if (!clientId || !/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(dest)) back("Indique el cliente, el origen y el destino.", "error");
  if (!Number.isFinite(rate) || rate <= 0) back("La tarifa por kilo debe ser mayor que cero.", "error");
  const client = await prisma.acctClient.findUnique({ where: { id: clientId }, select: { id: true } });
  if (!client) back("No se encontró el cliente.", "error");
  await prisma.clientRouteRate.upsert({
    where: { clientId_origin_dest: { clientId, origin, dest } },
    create: { clientId, agentKey: "ack", origin, dest, ratePerKg: rate, updatedBy: user.email },
    update: { ratePerKg: rate, updatedBy: user.email },
  });
  revalidatePath("/guias/rates");
  back("Tarifa del cliente guardada.");
}

export async function saveClientCharges(formData: FormData) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canViewFinance(user)) back("Rates is only for the accounting.", "error");
  const clientId = text(formData.get("clientId"));
  const number = (name: string) => {
    const value = Number(text(formData.get(name)).replace(/[$,]/g, ""));
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const pickupFlat = number("pickupFlat");
  const handlingPerKg = number("handlingPerKg");
  const transferFlat = number("transferFlat");
  const awbFee = number("awbFee");
  if (pickupFlat == null || handlingPerKg == null || transferFlat == null || awbFee == null) back("Los cargos del cliente no son válidos.", "error");
  await prisma.acctClient.update({
    where: { id: clientId },
    data: {
      pickupMode: text(formData.get("pickupMode")) === "flat" ? "flat" : "per_kg",
      pickupFlat,
      transferMode: text(formData.get("transferMode")) === "flat" ? "flat" : "per_kg",
      transferFlat,
      handlingPerKg,
      awbFee,
    },
  });
  revalidatePath("/guias/rates");
  revalidatePath("/guias/acct-clients");
  back("Cargos del cliente guardados.");
}
