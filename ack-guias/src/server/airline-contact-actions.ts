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
  if (!canManageGuias(user)) redirect("/guias?error=Only%20the%20ACK%20team%20can%20change%20the%20booking%20emails");
  return user;
}

/** Back to the Carriers page, with the carrier whose emails changed left open. */
function back(message: string, kind: "notice" | "error" = "notice", carrierId = ""): never {
  redirect(`/guias/carriers?${kind}=${encodeURIComponent(message)}${carrierId ? `&open=${encodeURIComponent(carrierId)}` : ""}`);
}

/**
 * The booking emails of a carrier: where a booking request for its AWB prefix goes. They are kept by the prefix of the
 * carrier, so a carrier needs its prefix first. Several emails can be typed together, separated by commas or lines.
 */
export async function addAirlineContacts(formData: FormData) {
  await requireTeam();
  const carrierId = text(formData.get("carrierId"));
  const carrier = await prisma.carrier.findUnique({ where: { id: carrierId }, select: { id: true, name: true, prefix: true } });
  if (!carrier) back("That carrier was not found.", "error");
  if (!carrier.prefix) back("Type the AWB prefix of the carrier and save it first.", "error", carrier.id);
  const { emails, refused } = parseEmails(String(formData.get("emails") ?? ""));
  if (refused.length) back(`Not an email: ${refused.join(", ")}.`, "error", carrier.id);
  if (emails.length === 0) back("Type at least one email.", "error", carrier.id);
  const name = text(formData.get("name")) || null;
  let added = 0;
  for (const email of emails) {
    const was = await prisma.airlineBookingContact.findUnique({ where: { prefix_email: { prefix: carrier.prefix, email } }, select: { id: true } });
    if (was) continue;
    await prisma.airlineBookingContact.create({ data: { prefix: carrier.prefix, airline: carrier.name, email, name } });
    added += 1;
  }
  revalidatePath("/guias/carriers");
  back(added === 0 ? "Those emails were already in the list." : `${added} ${added === 1 ? "email" : "emails"} added to ${carrier.name}.`, "notice", carrier.id);
}

export async function saveAirlineContact(formData: FormData) {
  await requireTeam();
  const id = text(formData.get("id"));
  const carrierId = text(formData.get("carrierId"));
  const { emails, refused } = parseEmails(text(formData.get("email")));
  if (refused.length || emails.length !== 1) back("Type one valid email.", "error", carrierId);
  const contact = await prisma.airlineBookingContact.findUnique({ where: { id } });
  if (!contact) back("That email is not in the list anymore.", "error", carrierId);
  const taken = await prisma.airlineBookingContact.findFirst({ where: { prefix: contact.prefix, email: emails[0], NOT: { id } }, select: { id: true } });
  if (taken) back("That carrier already has that email.", "error", carrierId);
  await prisma.airlineBookingContact.update({
    where: { id },
    data: { email: emails[0], name: text(formData.get("name")) || null, active: formData.get("active") === "on" },
  });
  revalidatePath("/guias/carriers");
  back("Saved.", "notice", carrierId);
}

export async function deleteAirlineContact(formData: FormData) {
  await requireTeam();
  await prisma.airlineBookingContact.deleteMany({ where: { id: text(formData.get("id")) } });
  revalidatePath("/guias/carriers");
  back("Email deleted.", "notice", text(formData.get("carrierId")));
}
