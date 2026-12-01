"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MAX_BOOKING_LINES, type BookingLineInput } from "@/lib/awb/booking";
import { requestBooking } from "@/server/booking-actions";

export type BookingAirline = { prefix: string; name: string; available: number; emails: string[] };

const blank = (): BookingLineInput => ({ origin: "", destination: "", pieces: "", kgs: "", rate: "", date: "" });
const COLUMNS: Array<{ key: keyof BookingLineInput; label: string; placeholder?: string; className?: string }> = [
  { key: "origin", label: "Origin", placeholder: "MIA", className: "w-20 uppercase" },
  { key: "destination", label: "Destination", placeholder: "BOG", className: "w-24 uppercase" },
  { key: "pieces", label: "Pcs", className: "w-16" },
  { key: "kgs", label: "Kgs", className: "w-24" },
  { key: "rate", label: "Rate asked ($/kg)", className: "w-28" },
  { key: "date", label: "Date", className: "w-40" },
];

/** The form to request a booking: the airline, the lines (one AWB each) and a note. It is emailed to the airline. */
export function BookingForm({ airlines }: { airlines: BookingAirline[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [prefix, setPrefix] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<BookingLineInput[]>([blank()]);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const airline = airlines.find((row) => row.prefix === prefix);

  function setLine(index: number, key: keyof BookingLineInput, value: string) {
    setLines(lines.map((line, at) => (at === index ? { ...line, [key]: value } : line)));
  }

  function send() {
    setMessage(null);
    start(async () => {
      const result = await requestBooking({ prefix, notes, lines });
      if (!result.ok) {
        setMessage({ kind: "error", text: result.error });
        return;
      }
      setMessage({ kind: "ok", text: `Booking requested. AWB ${result.awbs.join(", ")} marked as booked. Sent to ${result.to.join(", ")}.` });
      setLines([blank()]);
      setNotes("");
      router.refresh();
    });
  }

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4">
      <h2 className="font-display text-2xl">Request a booking</h2>
      <div className="grid gap-3 md:grid-cols-[2fr_3fr]">
        <label className="space-y-1.5 text-sm">
          <span className="text-muted-foreground">Airline</span>
          <select value={prefix} onChange={(event) => setPrefix(event.target.value)} className="block h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
            <option value="">Choose the airline</option>
            {airlines.map((row) => (
              <option key={row.prefix} value={row.prefix}>
                {row.prefix} {row.name} ({row.available} free)
              </option>
            ))}
          </select>
        </label>
        <p className="self-end pb-2 text-sm text-muted-foreground">
          {!airline
            ? "The request is emailed to the booking emails of the airline, and each line takes one free AWB number."
            : airline.emails.length === 0
              ? "This airline has no email for bookings. Add it in Airline emails."
              : `To: ${airline.emails.join(", ")}`}
        </p>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="py-1 pr-2">#</th>
              {COLUMNS.map((column) => (
                <th key={column.key} className="py-1 pr-2">
                  {column.label}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <tr key={index}>
                <td className="py-1 pr-2 text-muted-foreground">{index + 1}</td>
                {COLUMNS.map((column) => (
                  <td key={column.key} className="py-1 pr-2">
                    <Input
                      type={column.key === "date" ? "date" : "text"}
                      value={line[column.key]}
                      onChange={(event) => setLine(index, column.key, event.target.value)}
                      placeholder={column.placeholder}
                      maxLength={column.key === "origin" || column.key === "destination" ? 3 : undefined}
                      inputMode={column.key === "pieces" || column.key === "kgs" || column.key === "rate" ? "decimal" : undefined}
                      aria-label={`${column.label}, line ${index + 1}`}
                      className={column.className}
                    />
                  </td>
                ))}
                <td className="py-1">
                  {lines.length > 1 ? (
                    <button type="button" onClick={() => setLines(lines.filter((_, at) => at !== index))} className="text-sm text-stuck underline-offset-2 hover:underline">
                      Remove
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" onClick={() => setLines([...lines, blank()])} disabled={lines.length >= MAX_BOOKING_LINES}>
          Add another AWB
        </Button>
        {airline && lines.length > airline.available ? <span className="text-sm text-stuck">Only {airline.available} free {airline.available === 1 ? "number" : "numbers"} of {airline.name}.</span> : null}
      </div>

      <label className="block space-y-1.5 text-sm">
        <span className="text-muted-foreground">Notes for the airline</span>
        <textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows={3} maxLength={4000} className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm" placeholder="Commodity, special handling, flight preference…" />
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={send} disabled={pending || !prefix}>
          {pending ? "Sending…" : "Send booking request"}
        </Button>
        {message ? <span className={`text-sm ${message.kind === "ok" ? "text-teal" : "text-stuck"}`}>{message.text}</span> : null}
      </div>
    </section>
  );
}
