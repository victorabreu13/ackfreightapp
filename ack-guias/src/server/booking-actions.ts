"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canManageGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { bookingEmail, planBooking, type BookingInput } from "@/lib/awb/booking";
import { claimStockForBooking, discardBooking } from "@/lib/awb/booking-stock";
import { prisma } from "@/lib/db";
import { sendMail } from "@/lib/guias/mailer";

const ACK = "ack";

export type BookingResult = { ok: true; awbs: string[]; to: string[] } | { ok: false; error: string };

/**
 * Requests a booking from an airline. Each line takes one free AWB number of the airline and marks it booked, and the request
 * is emailed to the booking emails of the airline, with a copy to the person who asked. If the email cannot be sent nothing is
 * booked: the numbers go back to stock.
 */
export async function requestBooking(input: BookingInput): Promise<BookingResult> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Sign in again." };
  if (!canManageGuias(user)) return { ok: false, error: "Only the ACK team can request bookings." };

  const prefix = String(input.prefix ?? "").trim();
  const [info, contacts, available] = await Promise.all([
    prisma.airlinePrefix.findUnique({ where: { prefix }, select: { airline: true } }),
    prisma.airlineBookingContact.findMany({ where: { prefix, active: true }, orderBy: { createdAt: "asc" } }),
    prisma.awbStockNumber.count({ where: { prefix, agentKey: ACK, status: "available", documentId: null } }),
  ]);
  const airline = info?.airline ?? contacts[0]?.airline ?? prefix;
  const emails = contacts.map((contact) => contact.email);
  const plan = planBooking(input, { name: airline, available, emails });
  if ("error" in plan) return { ok: false, error: plan.error };

  const requester = { name: user.name?.trim() || user.email, email: user.email };
  const booking = await prisma.awbBooking.create({
    data: {
      prefix,
      airline,
      requestedById: user.id,
      requestedBy: requester.name,
      requestedEmail: requester.email,
      toEmails: emails.join(", "),
      notes: plan.notes,
      lines: {
        create: plan.lines.map((line, index) => ({
          origin: line.origin,
          destination: line.destination,
          pieces: line.pieces,
          kgs: line.kgs,
          rateRequested: line.rate,
          shipDate: line.shipDate ? new Date(`${line.shipDate}T00:00:00Z`) : null,
          sortOrder: index,
        })),
      },
    },
    include: { lines: { orderBy: { sortOrder: "asc" } } },
  });

  try {
    const awbs: string[] = [];
    for (const line of booking.lines) {
      const stock = await claimStockForBooking(prefix, line.id);
      if (!stock) {
        await discardBooking(booking.id);
        return { ok: false, error: `The free AWB numbers of ${airline} ran out while booking. Nothing was booked.` };
      }
      awbs.push(stock.awb);
    }
    const email = bookingEmail({
      airline,
      lines: plan.lines.map((line, index) => ({ ...line, awb: awbs[index] })),
      notes: plan.notes,
      requester,
    });
    const sent = await sendMail({ to: emails, subject: email.subject, text: email.text, html: email.html, replyTo: requester.email, bcc: requester.email });
    if (!sent.ok) {
      await discardBooking(booking.id);
      return { ok: false, error: `The email was not sent (${sent.error}). Nothing was booked.` };
    }
    revalidatePath("/guias/bookings");
    revalidatePath("/awb/stock");
    return { ok: true, awbs, to: emails };
  } catch (error) {
    await discardBooking(booking.id).catch(() => undefined);
    return { ok: false, error: error instanceof Error ? error.message : "The booking could not be requested." };
  }
}

/** Gives a booked number back to stock, for a line the airline did not confirm. The number must not be on an AWB yet. */
export async function cancelBookingLine(formData: FormData) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!canManageGuias(user)) redirect("/guias?error=Only%20the%20ACK%20team%20can%20change%20bookings");
  const lineId = String(formData.get("lineId") ?? "").trim();
  const released = await prisma.awbStockNumber.updateMany({
    where: { bookingLineId: lineId, status: "booked", documentId: null },
    data: { status: "available", bookingLineId: null },
  });
  revalidatePath("/guias/bookings");
  revalidatePath("/awb/stock");
  const message = released.count === 1 ? "The AWB number went back to stock. Tell the airline the booking is cancelled." : "That number is no longer booked.";
  redirect(`/guias/bookings?${released.count === 1 ? "notice" : "error"}=${encodeURIComponent(message)}`);
}
