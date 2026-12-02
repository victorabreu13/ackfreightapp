import { redirect } from "next/navigation";
import { GuiaEyebrow } from "@/components/guia-eyebrow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canManageGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { loadAirlineNames } from "@/lib/awb/airline-names-db";
import { prisma } from "@/lib/db";
import { addAirlineContacts, deleteAirlineContact, saveAirlineContact } from "@/server/airline-contact-actions";

function one(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

const AREA = "block w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

export default async function AirlineEmailsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canManageGuias(user)) redirect("/guias?error=Only%20the%20ACK%20team%20can%20open%20the%20airline%20emails");
  const params = await searchParams;
  const notice = one(params, "notice");
  const error = one(params, "error");
  const [contacts, names] = await Promise.all([
    prisma.airlineBookingContact.findMany({ orderBy: [{ prefix: "asc" }, { createdAt: "asc" }] }),
    loadAirlineNames(),
  ]);
  const groups = new Map<string, { airline: string; rows: typeof contacts }>();
  for (const contact of contacts) {
    const group = groups.get(contact.prefix) ?? { airline: contact.airline, rows: [] };
    group.rows.push(contact);
    groups.set(contact.prefix, group);
  }

  return (
    <div className="space-y-6">
      <div>
        <GuiaEyebrow />
        <h1 className="font-display text-4xl">Airline emails</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
          Where each airline receives the booking requests. A request from Booking requests goes to every active email of the airline, with a copy to the person who sends it.
        </p>
      </div>
      {notice ? <p className="rounded-md bg-secondary px-3 py-2 text-sm">{notice}</p> : null}
      {error ? <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">{error}</p> : null}

      <section className="space-y-3">
        {groups.size === 0 ? <p className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">No airline has an email yet. Add the first one below.</p> : null}
        {[...groups.entries()].map(([prefix, group]) => (
          <details key={prefix} className="rounded-lg border border-border bg-card">
            <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
              <span className="font-medium">
                <span className="font-mono">{prefix}</span> {group.airline}
              </span>
              <span className="text-muted-foreground">
                {group.rows.filter((row) => row.active).length} active of {group.rows.length}
              </span>
            </summary>
            <div className="space-y-3 border-t border-border p-4">
              {group.rows.map((row) => (
                <div key={row.id} className="flex flex-wrap items-end gap-3">
                  <form action={saveAirlineContact} className="flex flex-1 flex-wrap items-end gap-3">
                    <input type="hidden" name="id" value={row.id} />
                    <label className="min-w-64 flex-1 space-y-1 text-sm">
                      <span className="text-muted-foreground">Email</span>
                      <Input name="email" type="email" required defaultValue={row.email} />
                    </label>
                    <label className="min-w-40 space-y-1 text-sm">
                      <span className="text-muted-foreground">Contact (optional)</span>
                      <Input name="name" defaultValue={row.name ?? ""} />
                    </label>
                    <label className="flex items-center gap-2 pb-2 text-sm">
                      <input type="checkbox" name="active" defaultChecked={row.active} />
                      Active
                    </label>
                    <Button type="submit" variant="outline">
                      Save
                    </Button>
                  </form>
                  <form action={deleteAirlineContact}>
                    <input type="hidden" name="id" value={row.id} />
                    <button type="submit" className="pb-2 text-sm text-stuck underline-offset-2 hover:underline">
                      Delete
                    </button>
                  </form>
                </div>
              ))}
            </div>
          </details>
        ))}
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <h2 className="font-display text-2xl">Add emails</h2>
        <form action={addAirlineContacts} className="grid gap-3 md:grid-cols-[1fr_2fr]">
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">AWB prefix</span>
            <Input name="prefix" inputMode="numeric" maxLength={3} required list="known-prefixes" placeholder="045" />
            <datalist id="known-prefixes">
              {[...names.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([prefix, airline]) => (
                <option key={prefix} value={prefix}>
                  {airline}
                </option>
              ))}
            </datalist>
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">Airline name (only if the prefix is new)</span>
            <Input name="airline" placeholder="LATAM" />
          </label>
          <label className="space-y-1 text-sm md:col-span-2">
            <span className="text-muted-foreground">Emails, separated by commas or one per line</span>
            <textarea name="emails" rows={3} required className={AREA} placeholder={"cargo.bookings@latam.com\nmia.ops@latam.com"} />
          </label>
          <label className="space-y-1 text-sm md:col-span-2">
            <span className="text-muted-foreground">Contact name (optional, for all the emails above)</span>
            <Input name="name" />
          </label>
          <div className="md:col-span-2">
            <Button type="submit">Add</Button>
          </div>
        </form>
      </section>
    </div>
  );
}
