import { prisma } from "@/lib/db";

const ACK = "ack";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Takes the next free number of the airline for a line of a booking and marks it booked. Two requests at once never take the
 * same number: the update only wins while the number is still available.
 */
export async function claimStockForBooking(prefix: string, lineId: string, attempts = 12) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const next = await prisma.awbStockNumber.findFirst({
      where: { prefix, agentKey: ACK, status: "available", documentId: null },
      orderBy: { serial: "asc" },
    });
    if (!next) return null;
    const won = await prisma.awbStockNumber.updateMany({
      where: { id: next.id, status: "available", documentId: null },
      data: { status: "booked", bookingLineId: lineId },
    });
    if (won.count === 1) return next;
    await sleep(15 + Math.floor(Math.random() * 40) + attempt * 8);
  }
  return null;
}

/** Gives back to stock the numbers a booking still holds (the ones no AWB has taken), and deletes the booking. */
export async function discardBooking(bookingId: string): Promise<void> {
  await prisma.awbStockNumber.updateMany({
    where: { bookingLine: { bookingId }, status: "booked", documentId: null },
    data: { status: "available", bookingLineId: null },
  });
  await prisma.awbBooking.deleteMany({ where: { id: bookingId } });
}
