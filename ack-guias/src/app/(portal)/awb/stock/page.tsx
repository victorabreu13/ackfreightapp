import Link from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectAll } from "@/components/select-all";
import { StockSelection } from "@/components/stock-selection";
import { Textarea } from "@/components/ui/textarea";
import { canManageGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { loadAirlineNames } from "@/lib/awb/airline-names-db";
import { MANUAL_STATUSES, STOCK_STATUS_LABEL, stockRoute } from "@/lib/awb/booking";
import { prisma } from "@/lib/db";
import { setStockStatus, setStockStatusBulk, uploadAwbStock } from "@/server/stock-actions";

function one(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

const SHOWN = 150;
const STATUSES = ["available", "booked", "reserved", "used", "void"] as const;
const BADGE: Record<string, string> = {
  available: "bg-[#e5f3ef] text-teal",
  booked: "bg-[#fff1e4] text-stuck",
  reserved: "bg-secondary text-foreground",
  used: "bg-secondary text-muted-foreground",
  void: "bg-[#fde8e8] text-destructive",
};

export default async function AwbStockPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canManageGuias(user)) redirect("/guias");
  const query = await searchParams;
  const filterPrefix = (one(query, "prefix") ?? "").replace(/\D/g, "").slice(0, 3);
  const filterStatus = STATUSES.find((status) => status === one(query, "status")) ?? "";
  const q = (one(query, "q") ?? "").trim();
  const where = {
    agentKey: "ack",
    ...(filterPrefix ? { prefix: filterPrefix } : {}),
    ...(filterStatus ? { status: filterStatus } : {}),
    ...(q ? { awb: { contains: q } } : {}),
  };
  const [prefixes, airlineOf, groups, rows, matching] = await Promise.all([
    prisma.airlinePrefix.findMany({ orderBy: { prefix: "asc" } }),
    loadAirlineNames(),
    prisma.awbStockNumber.groupBy({ by: ["prefix", "status"], where: { agentKey: "ack" }, _count: true }),
    prisma.awbStockNumber.findMany({
      where,
      orderBy: [{ prefix: "asc" }, { serial: "asc" }],
      take: SHOWN,
      select: {
        id: true,
        awb: true,
        status: true,
        documentId: true,
        document: { select: { departure: true, destination: true } },
        bookingLine: { select: { origin: true, destination: true, booking: { select: { requestedBy: true, sentAt: true } } } },
      },
    }),
    prisma.awbStockNumber.count({ where }),
  ]);
  const added = one(query, "added");
  const note = one(query, "note");
  const notice = one(query, "notice");
  const byPrefix = new Map<string, Record<string, number>>();
  for (const row of groups) {
    const counts = byPrefix.get(row.prefix) ?? {};
    counts[row.status] = (counts[row.status] ?? 0) + row._count;
    byPrefix.set(row.prefix, counts);
  }
  const availableCount = groups.filter((row) => row.status === "available" && (!filterPrefix || row.prefix === filterPrefix)).reduce((sum, row) => sum + row._count, 0);
  const link = (prefix: string, status: string) => `/awb/stock?prefix=${prefix}${status ? `&status=${status}` : ""}#numbers`;
  const returnTo = `/awb/stock?${new URLSearchParams({ ...(filterPrefix ? { prefix: filterPrefix } : {}), ...(filterStatus ? { status: filterStatus } : {}), ...(q ? { q } : {}) }).toString()}`;

  return (
    <div className="space-y-6">
      <div>
        <Link href="/guias" className="text-xs uppercase tracking-[0.16em] text-muted-foreground">
          AWBs
        </Link>
        <h1 className="mt-2 font-display text-4xl">AWB stock</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          Stock belongs to ACK TEAM LLC. The 8th digit must equal the first 7 digits modulo 7. A 7-digit start gets that
          check digit added. Prefixes include 045 LATAM, 729 Avianca, and 810 Amerijet.
        </p>
      </div>
      {one(query, "error") ? <p className="rounded-md bg-[#fde8e8] px-4 py-3 text-sm text-destructive">{one(query, "error")}</p> : null}
      {notice ? <p className="rounded-md bg-[#e5f3ef] px-4 py-3 text-sm text-teal">{notice}</p> : null}
      {added != null ? (
        <p className="rounded-md bg-[#e5f3ef] px-4 py-3 text-sm text-teal">
          Added {added}. Duplicates skipped: {one(query, "duplicates") ?? "0"}. Rejected lines: {one(query, "rejected") ?? "0"}.
          {note ? ` ${note}` : ""}
        </p>
      ) : null}

      <section className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-2xl">Remaining by airline</h2>
          <Link href="/guias/bookings" className="text-sm underline underline-offset-2">
            Request a booking
          </Link>
        </div>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="py-2">Prefix</th>
              <th className="py-2">Airline</th>
              <th className="py-2">Available</th>
              <th className="py-2">Booked</th>
              <th className="py-2">In a draft</th>
              <th className="py-2">Used</th>
              <th className="py-2">Void</th>
            </tr>
          </thead>
          <tbody>
            {byPrefix.size === 0 ? (
              <tr>
                <td colSpan={7} className="py-4 text-muted-foreground">
                  Stock is empty.
                </td>
              </tr>
            ) : (
              [...byPrefix.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([prefix, counts]) => (
                  <tr key={prefix} className="border-t border-border">
                    <td className="py-2 font-mono">{prefix}</td>
                    <td className="py-2">{airlineOf.get(prefix) ?? ""}</td>
                    {STATUSES.map((status) => (
                      <td key={status} className={`py-2 ${status === "available" ? "font-semibold" : "text-muted-foreground"}`}>
                        {counts[status] ? (
                          <Link href={link(prefix, status)} className="underline-offset-2 hover:underline">
                            {counts[status]}
                          </Link>
                        ) : (
                          0
                        )}
                      </td>
                    ))}
                  </tr>
                ))
            )}
          </tbody>
        </table>
      </section>

      <section id="numbers" className="space-y-3 rounded-lg border border-border bg-card p-4">
        <h2 className="font-display text-2xl">Numbers</h2>
        <form className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">Airline</span>
            <select name="prefix" defaultValue={filterPrefix} className="block h-10 rounded-md border border-input bg-background px-3 text-sm">
              <option value="">All</option>
              {[...byPrefix.keys()].sort().map((prefix) => (
                <option key={prefix} value={prefix}>
                  {prefix} {airlineOf.get(prefix) ?? ""}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">Status</span>
            <select name="status" defaultValue={filterStatus} className="block h-10 rounded-md border border-input bg-background px-3 text-sm">
              <option value="">All</option>
              {STATUSES.map((status) => (
                <option key={status} value={status}>
                  {STOCK_STATUS_LABEL[status]}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">Number</span>
            <Input name="q" defaultValue={q} placeholder="22416284" className="w-44 font-mono" />
          </label>
          <Button type="submit" variant="outline">
            Filter
          </Button>
          {filterPrefix || filterStatus || q ? (
            <Link href="/awb/stock#numbers" className="pb-2 text-sm underline-offset-2 hover:underline">
              Clear
            </Link>
          ) : null}
        </form>
        <p className="text-xs text-muted-foreground">
          {matching > SHOWN ? `Showing the first ${SHOWN} of ${matching}. Filter to find the rest.` : `${matching} ${matching === 1 ? "number" : "numbers"}.`} Change the status by hand when something happened outside the system (a number booked by phone, used on a paper AWB, lost). A number that an AWB holds is changed from the AWB.
        </p>
        <StockSelection formId="bulk-form" availableCount={availableCount} prefix={filterPrefix} />
        <form id="bulk-form" action={setStockStatusBulk} className="flex flex-wrap items-center gap-2 rounded-md bg-secondary px-3 py-2 text-sm">
          <input type="hidden" name="returnTo" value={returnTo} />
          <span className="font-medium">With the numbers ticked:</span>
          <select name="status" defaultValue="" aria-label="Status for the numbers ticked" className="block h-9 rounded-md border border-input bg-background px-2 text-sm">
            <option value="" disabled>
              Change status to…
            </option>
            {MANUAL_STATUSES.map((status) => (
              <option key={status} value={status}>
                {STOCK_STATUS_LABEL[status]}
              </option>
            ))}
          </select>
          <Button type="submit" variant="outline" className="h-9 px-3">
            Apply
          </Button>
        </form>
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="w-8 py-2">
                <SelectAll formId="bulk-form" name="ids" />
              </th>
              <th className="py-2">AWB</th>
              <th className="py-2">Status</th>
              <th className="py-2">Route</th>
              <th className="py-2">Detail</th>
              <th className="py-2">Change status</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-4 text-muted-foreground">
                  No number matches.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.id} className="border-t border-border align-middle">
                  <td className="py-2">
                    {row.documentId ? null : <input type="checkbox" name="ids" value={row.id} form="bulk-form" data-status={row.status} aria-label={`Tick ${row.awb}`} />}
                  </td>
                  <td className="py-2 font-mono">{row.awb}</td>
                  <td className="py-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[row.status] ?? "bg-secondary"}`}>{STOCK_STATUS_LABEL[row.status] ?? row.status}</span>
                  </td>
                  <td className="py-2 font-mono">{stockRoute(row)}</td>
                  <td className="py-2 text-muted-foreground">
                    {row.documentId ? (
                      <Link href={`/guias/${row.documentId}`} className="underline underline-offset-2">
                        Open the AWB
                      </Link>
                    ) : row.bookingLine && row.status === "booked" ? (
                      `Booking by ${row.bookingLine.booking.requestedBy}, ${row.bookingLine.booking.sentAt.toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", timeZone: "America/New_York" })}`
                    ) : (
                      ""
                    )}
                  </td>
                  <td className="py-2">
                    {row.documentId ? (
                      <span className="text-xs text-muted-foreground">From the AWB</span>
                    ) : (
                      <form action={setStockStatus} className="flex items-center gap-2">
                        <input type="hidden" name="id" value={row.id} />
                        <input type="hidden" name="returnTo" value={returnTo} />
                        <select name="status" defaultValue={row.status} aria-label={`Status of ${row.awb}`} className="block h-9 rounded-md border border-input bg-background px-2 text-sm">
                          {row.status === "reserved" ? (
                            <option value="reserved" disabled>
                              In a draft
                            </option>
                          ) : null}
                          {MANUAL_STATUSES.map((status) => (
                            <option key={status} value={status}>
                              {STOCK_STATUS_LABEL[status]}
                            </option>
                          ))}
                        </select>
                        <Button type="submit" variant="outline" className="h-9 px-3">
                          Save
                        </Button>
                      </form>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <form action={uploadAwbStock} className="grid gap-4 rounded-lg border border-border bg-card p-5 lg:grid-cols-2">
        <input type="hidden" name="agentKey" value="ack" />
        <h2 className="font-display text-2xl lg:col-span-2">Add stock</h2>
        <p className="text-sm text-muted-foreground lg:col-span-2">Issuing agent: ACK TEAM LLC</p>
        <label className="space-y-1.5">
          <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Prefix for bare serials</span>
          <select name="prefix" className="field" defaultValue="">
            <option value="">Only when a line is 8 digits</option>
            {prefixes.map((row) => (
              <option key={row.prefix} value={row.prefix}>
                {row.prefix} {row.airline}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1.5 lg:col-span-2">
          <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Paste a list</span>
          <Textarea name="pasted" placeholder={"045-22416284\n729-95048310\n810,5104380,10"} className="min-h-36 font-mono" />
        </label>
        <label className="space-y-1.5">
          <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Or start number</span>
          <Input name="start" placeholder="22416284 or 045-22416284" className="font-mono" />
        </label>
        <label className="space-y-1.5">
          <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Count</span>
          <Input name="count" type="number" min={1} max={500} placeholder="25" />
        </label>
        <label className="space-y-1.5 lg:col-span-2">
          <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Or CSV / Excel</span>
          <Input name="file" type="file" accept=".csv,.txt,.xlsx,.xls" />
          <span className="block text-xs text-muted-foreground">
            One AWB per line (`045-22416284`), two columns (`prefix,serial`), or three (`prefix,start,count`). A header
            named awb, prefix, number, or mawb is skipped.
          </span>
        </label>
        <div>
          <Button type="submit">Upload stock</Button>
        </div>
      </form>
    </div>
  );
}
