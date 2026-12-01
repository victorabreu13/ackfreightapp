"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canManageGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { parseEmails } from "@/lib/awb/booking";
import { prisma } from "@/lib/db";

function text(value: FormDataEntryValue | null): string {
  return String(value ?? "").trim();
}

async function requireTeam() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canManageGuias(user)) redirect("/guias?error=Only%20the%20ACK%20team%20can%20change%20the%20airline%20emails");
  return user;
}

function back(message: string, kind: "notice" | "error" = "notice"): never {
  redirect(`/guias/airline-emails?${kind}=${encodeURIComponent(message)}`);
}

/** Adds one or more booking emails to an airline. Several can be typed together, separated by commas or lines. */
export async function addAirlineContacts(formData: FormData) {
  await requireTeam();
  const prefix = text(formData.get("prefix")).replace(/\D/g, "");
  if (!/^\d{3}$/.test(prefix)) back("The airline prefix is 3 digits, like 045.", "error");
  const { emails, refused } = parseEmails(String(formData.get("emails") ?? ""));
  if (refused.length) back(`Not an email: ${refused.join(", ")}.`, "error");
  if (emails.length === 0) back("Type at least one email.", "error");
  const known = await prisma.airlinePrefix.findUnique({ where: { prefix }, select: { airline: true } });
  const existing = await prisma.airlineBookingContact.findFirst({ where: { prefix }, select: { airline: true } });
  const airline = text(formData.get("airline")).toUpperCase() || known?.airline || existing?.airline || "";
  if (!airline) back("Type the name of the airline.", "error");
  const name = text(formData.get("name")) || null;
  let added = 0;
  for (const email of emails) {
    const was = await prisma.airlineBookingContact.findUnique({ where: { prefix_email: { prefix, email } }, select: { id: true } });
    if (was) continue;
    await prisma.airlineBookingContact.create({ data: { prefix, airline, email, name } });
    added += 1;
  }
  revalidatePath("/guias/airline-emails");
  back(added === 0 ? "Those emails were already in the list." : `${added} ${added === 1 ? "email" : "emails"} added to ${airline}.`);
}

export async function saveAirlineContact(formData: FormData) {
  await requireTeam();
  const id = text(formData.get("id"));
  const { emails, refused } = parseEmails(text(formData.get("email")));
  if (refused.length || emails.length !== 1) back("Type one valid email.", "error");
  const contact = await prisma.airlineBookingContact.findUnique({ where: { id } });
  if (!contact) back("That email is not in the list anymore.", "error");
  const taken = await prisma.airlineBookingContact.findFirst({ where: { prefix: contact.prefix, email: emails[0], NOT: { id } }, select: { id: true } });
  if (taken) back("That airline already has that email.", "error");
  await prisma.airlineBookingContact.update({
    where: { id },
    data: { email: emails[0], name: text(formData.get("name")) || null, active: formData.get("active") === "on" },
  });
  revalidatePath("/guias/airline-emails");
  back("Saved.");
}

export async function deleteAirlineContact(formData: FormData) {
  await requireTeam();
  await prisma.airlineBookingContact.deleteMany({ where: { id: text(formData.get("id")) } });
  revalidatePath("/guias/airline-emails");
  back("Email deleted.");
}
