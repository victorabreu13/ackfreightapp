import Link from "next/link";
import { redirect } from "next/navigation";
import { GuiaEyebrow } from "@/components/guia-eyebrow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canReadGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { usd } from "@/lib/guias/acct-format";
import { awbReportFiltersFrom, awbReportQuery, filterAwbReport, totalsOfReport } from "@/lib/guias/awb-report";
import { loadAwbReportChoices, loadAwbReportRows } from "@/lib/guias/awb-report-data";
import { CHW_AFTER_INVOICE_ALERT } from "@/lib/guias/billing-rules";
import { MigrationPending } from "@/components/migration-pending";
import { isPendingMigration, logMigrationError } from "@/lib/guias/migration-error";

const SELECT = "h-10 rounded-md border border-input bg-background px-3 text-sm";
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const number = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });

function one(params: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
}

export default async function AwbReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canReadGuias(user)) redirect("/login");
  const filters = awbReportFiltersFrom(one(await searchParams), today());
  let all;
  let choices;
  try {
    [all, choices] = await Promise.all([loadAwbReportRows(), loadAwbReportChoices()]);
  } catch (caught) {
    if (!isPendingMigration(caught)) throw caught;
    logMigrationError("/guias/awb-report", caught);
    return <MigrationPending />;
  }
  const rows = filterAwbReport(all, filters);
  const totals = totalsOfReport(rows);
  const uninvoiced = all.filter((row) => row.uninvoiced).length;
  const download = (format: string) => `/api/guias/awb-report?${awbReportQuery(filters, { format })}`;
  const th = "px-2 py-2 whitespace-nowrap";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <GuiaEyebrow />
          <h1 className="font-display text-4xl">AWB report</h1>
          <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
            Choose the dates, narrow the list, and download the same rows as a PDF or an Excel file. Issued AWBs with no invoice after 24 hours are marked in red.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={download("pdf")} className="rounded-md border border-border px-3 py-1.5 text-sm">
            Download PDF
          </a>
          <a href={download("excel")} className="rounded-md border border-border px-3 py-1.5 text-sm">
            Download Excel
          </a>
        </div>
      </div>

      <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">
        Issued without invoice: {uninvoiced}
        {uninvoiced ? (
          <>
            {" · "}
            <Link href={`/guias/awb-report?${awbReportQuery({ ...filters, from: "2020-01-01", to: today(), status: "uninvoiced" })}`} className="underline-offset-2 hover:underline">
              Show them
            </Link>
          </>
        ) : null}
      </p>

      <form className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1 text-xs text-muted-foreground">
            From
            <Input name="from" type="date" defaultValue={filters.from} className="h-10 w-40" />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            To
            <Input name="to" type="date" defaultValue={filters.to} className="h-10 w-40" />
          </label>
          <select name="client" defaultValue={filters.client} aria-label="Client" className={SELECT}>
            <option value="">All clients</option>
            {choices.clients.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <select name="route" defaultValue={filters.route} aria-label="Route" className={SELECT}>
            <option value="">All routes</option>
            {choices.routes.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <select name="airline" defaultValue={filters.airline} aria-label="Airline" className={SELECT}>
            <option value="">All airlines</option>
            {choices.airlines.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <select name="status" defaultValue={filters.status} aria-label="Status" className={SELECT}>
            <option value="">All statuses</option>
            <option value="draft">Draft</option>
            <option value="issued">Issued</option>
            <option value="facturada">Facturada</option>
            <option value="pagada">Pagada</option>
            <option value="uninvoiced">Issued without invoice</option>
          </select>
          <Button type="submit">Show</Button>
        </div>
      </form>

      <section className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-2 lg:grid-cols-6">
        {[
          ["AWBs", String(totals.awbs)],
          ["Pieces", number(totals.pieces)],
          ["CHW", number(totals.chw)],
          ["Invoiced", usd(totals.invoiced)],
          ["Airline cost", usd(totals.airlineCost)],
          ["Profit", usd(totals.profit)],
        ].map(([label, value]) => (
          <div key={label} className="bg-card p-4">
            <p className="text-xs uppercase tracking-[0.12em] text-muted-foreground">{label}</p>
            <p className={`mt-1 text-2xl font-semibold ${label === "Profit" && totals.profit < 0 ? "text-stuck" : ""}`}>{value}</p>
          </div>
        ))}
      </section>

      {rows.length === 0 ? <p className="rounded-lg border border-dashed border-border bg-card px-4 py-10 text-sm text-muted-foreground">There are no AWBs with these filters.</p> : null}

      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full min-w-[1280px] text-left text-sm">
          <thead className="border-b border-border text-xs uppercase tracking-[0.12em] text-muted-foreground">
            <tr>
              {["Date", "AWB", "Client", "Route", "Pieces", "Gross kg", "CHW", "Agreed rate", "Invoiced", "QB invoice", "Airline cost", "Profit", "DG", "AES/ITN", "Booked by", "Payment"].map((label) => (
                <th key={label} className={th}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className={`border-b border-border ${row.overdue || row.negativeProfit ? "bg-[#fff1e4] text-stuck" : ""}`}>
                <td className="whitespace-nowrap px-2 py-2">{row.date}</td>
                <td className="px-2 py-2">
                  <Link href={`/guias/${row.id}`} className="font-medium underline-offset-2 hover:underline">
                    {row.awb || "Draft"}
                  </Link>
                  {row.chwChangedAfterInvoice ? <span className="mt-1 block text-xs">{CHW_AFTER_INVOICE_ALERT}</span> : null}
                  {row.chwMismatch ? <span className="mt-1 block text-xs">CHW differs from QuickBooks ({row.qboChargeableWeight})</span> : null}
                </td>
                <td className="px-2 py-2">{row.client || "—"}</td>
                <td className="px-2 py-2">{row.route || "—"}</td>
                <td className="px-2 py-2">{row.pieces || "—"}</td>
                <td className="px-2 py-2">{number(row.gross)}</td>
                <td className="px-2 py-2">{number(row.chw)}</td>
                <td className="px-2 py-2">{row.agreedRate != null ? usd(row.agreedRate) : "—"}</td>
                <td className="px-2 py-2">{row.invoiced != null ? usd(row.invoiced) : "—"}</td>
                <td className="px-2 py-2">{row.invoiceNo || "—"}</td>
                <td className="px-2 py-2">{row.airlineCost != null ? usd(row.airlineCost) : "—"}</td>
                <td className={`px-2 py-2 ${row.negativeProfit ? "font-semibold text-stuck" : ""}`}>{row.profit != null ? usd(row.profit) : "—"}</td>
                <td className="px-2 py-2">{row.dg ? "Yes" : "No"}</td>
                <td className="px-2 py-2">{row.aesItn || "—"}</td>
                <td className="px-2 py-2">{row.bookedBy || "—"}</td>
                <td className="px-2 py-2">{row.payment}</td>
              </tr>
            ))}
            <tr className="font-semibold">
              <td className="px-2 py-2" colSpan={4}>
                Total · {totals.awbs} AWBs
              </td>
              <td className="px-2 py-2">{number(totals.pieces)}</td>
              <td className="px-2 py-2" />
              <td className="px-2 py-2">{number(totals.chw)}</td>
              <td className="px-2 py-2" />
              <td className="px-2 py-2">{usd(totals.invoiced)}</td>
              <td className="px-2 py-2" />
              <td className="px-2 py-2">{usd(totals.airlineCost)}</td>
              <td className="px-2 py-2">{usd(totals.profit)}</td>
              <td className="px-2 py-2" colSpan={4} />
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
