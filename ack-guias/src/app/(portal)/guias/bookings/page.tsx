import Link from "next/link";
import { redirect } from "next/navigation";
import { BookingForm, type BookingAirline } from "@/components/booking-form";
import { GuiaEyebrow } from "@/components/guia-eyebrow";
import { canManageGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { bookingLineStatus } from "@/lib/awb/booking";
import { prisma } from "@/lib/db";
import { cancelBookingLine } from "@/server/booking-actions";

function one(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

const STATUS = {
  booked: { label: "Booked", className: "bg-[#fff1e4] text-stuck" },
  used: { label: "Used", className: "bg-[#e5f3ef] text-teal" },
  void: { label: "Void", className: "bg-secondary text-muted-foreground" },
  released: { label: "Released", className: "bg-secondary text-muted-foreground" },
} as const;

const dayText = (date: Date) => date.toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", timeZone: "UTC" });
const kgText = (value: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);

export default async function BookingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canManageGuias(user)) redirect("/guias?error=Only%20the%20ACK%20team%20can%20open%20the%20booking%20requests");
  const params = await searchParams;
  const notice = one(params, "notice");
  const error = one(params, "error");

  const [prefixes, free, contacts, bookings] = await Promise.all([
    prisma.airlinePrefix.findMany({ select: { prefix: true, airline: true } }),
    prisma.awbStockNumber.groupBy({ by: ["prefix"], where: { agentKey: "ack", status: "available", documentId: null }, _count: true }),
    prisma.airlineBookingContact.findMany({ where: { active: true }, select: { prefix: true, airline: true, email: true } }),
    prisma.awbBooking.findMany({
      orderBy: { createdAt: "desc" },
      take: 60,
      include: { lines: { orderBy: { sortOrder: "asc" }, include: { stock: { select: { awb: true, status: true, documentId: true } } } } },
    }),
  ]);
  const names = new Map<string, string>();
  for (const row of contacts) names.set(row.prefix, row.airline);
  for (const row of prefixes) names.set(row.prefix, row.airline);
  const all = new Set<string>([...names.keys(), ...free.map((row) => row.prefix)]);
  const airlines: BookingAirline[] = [...all]
    .sort()
    .map((prefix) => ({
      prefix,
      name: names.get(prefix) ?? prefix,
      available: free.find((row) => row.prefix === prefix)?._count ?? 0,
      emails: contacts.filter((row) => row.prefix === prefix).map((row) => row.email),
    }));

  return (
    <div className="space-y-6">
      <div>
        <GuiaEyebrow />
        <h1 className="font-display text-4xl">Booking requests</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
          Ask an airline for a booking by email. Every line takes the next free AWB number of the airline from the stock and marks it <b>booked</b>, so nobody else uses it. When you make the AWB, type that number to use it. The emails of each airline are in{" "}
          <Link href="/guias/airline-emails" className="underline underline-offset-2">
            Airline emails
          </Link>
          .
        </p>
      </div>
      {notice ? <p className="rounded-md bg-secondary px-3 py-2 text-sm">{notice}</p> : null}
      {error ? <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">{error}</p> : null}

      <BookingForm airlines={airlines} />

      <section className="space-y-3">
        <h2 className="font-display text-2xl">Requests sent</h2>
        {bookings.length === 0 ? <p className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">No booking has been requested yet.</p> : null}
        {bookings.map((booking) => (
          <div key={booking.id} className="rounded-lg border border-border bg-card p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="font-medium">
                <span className="font-mono">{booking.prefix}</span> {booking.airline}
              </p>
              <p className="text-sm text-muted-foreground">
                {booking.requestedBy} · {booking.sentAt.toLocaleString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} · to {booking.toEmails}
              </p>
            </div>
            <table className="mt-3 w-full text-left text-sm">
              <thead className="text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="py-1">AWB</th>
                  <th className="py-1">Route</th>
                  <th className="py-1">Pcs</th>
                  <th className="py-1">Kgs</th>
                  <th className="py-1">Rate asked</th>
                  <th className="py-1">Date</th>
                  <th className="py-1">Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {booking.lines.map((line) => {
                  const status = bookingLineStatus(line.stock?.status);
                  return (
                    <tr key={line.id} className="border-t border-border">
                      <td className="py-2 font-mono">
                        {line.stock && status !== "released" ? line.stock.awb : "-"}
                        {line.stock?.documentId && status === "used" ? (
                          <Link href={`/guias/${line.stock.documentId}`} className="ml-2 font-sans text-xs underline underline-offset-2">
                            open AWB
                          </Link>
                        ) : null}
                      </td>
                      <td className="py-2">
                        {line.origin} - {line.destination}
                      </td>
                      <td className="py-2">{line.pieces ?? "-"}</td>
                      <td className="py-2">{kgText(line.kgs)}</td>
                      <td className="py-2">{line.rateRequested == null ? "-" : `$${line.rateRequested.toFixed(2)}/kg`}</td>
                      <td className="py-2">{line.shipDate ? dayText(line.shipDate) : "-"}</td>
                      <td className="py-2">
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS[status].className}`}>{STATUS[status].label}</span>
                      </td>
                      <td className="py-2 text-right">
                        {status === "booked" && !line.stock?.documentId ? (
                          <form action={cancelBookingLine}>
                            <input type="hidden" name="lineId" value={line.id} />
                            <button type="submit" className="text-sm text-stuck underline-offset-2 hover:underline">
                              Cancel and free the number
                            </button>
                          </form>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {booking.notes ? <p className="mt-2 whitespace-pre-line text-sm text-muted-foreground">Notes: {booking.notes}</p> : null}
          </div>
        ))}
      </section>
    </div>
  );
}
