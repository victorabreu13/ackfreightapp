"use client";

import { useEffect, useMemo, useState } from "react";
import { CommissionRow, type DetailShipment, type DetailSplit } from "@/components/commission-row";
import { SelectAll } from "@/components/select-all";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { shortDate, usd } from "@/lib/guias/acct-format";
import {
  commissionCsv,
  commissionStatement,
  commissionTotal,
  filterCommissionRows,
  type CommissionListRow,
} from "@/lib/guias/commission-list";

export type CommissionBoardRow = CommissionListRow & {
  shipmentId: string;
  shipment: DetailShipment;
  splits: DetailSplit[];
  invoice: { number: number; status: string } | null;
};

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * The commissions of one person: live search, the selection bar, copy and export, and the table.
 * Search stays on the rows already loaded for the Period, dates, status and client-paid filters.
 */
export function CommissionsBoard({
  person,
  today,
  rows,
  returnTo,
  markCommissions,
  setClientPaid,
}: {
  person: string;
  today: string;
  rows: CommissionBoardRow[];
  returnTo: string;
  markCommissions: (formData: FormData) => void | Promise<void>;
  setClientPaid: (formData: FormData) => void | Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [paidOn, setPaidOn] = useState(today);
  const [toast, setToast] = useState<string | null>(null);
  const visible = useMemo(() => filterCommissionRows(rows, query), [rows, query]);
  const visibleIds = useMemo(() => new Set(visible.map((row) => row.splitId)), [visible]);
  const selectedRows = visible.filter((row) => selected.includes(row.splitId));
  const exportRows = selectedRows.length > 0 ? selectedRows : visible;
  const shownTotal = commissionTotal(visible);
  const selectedTotal = commissionTotal(selectedRows);

  useEffect(() => {
    const read = () =>
      setSelected(
        Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="splitId"]'))
          .filter((box) => box.checked && box.form?.id === "commission-form" && visibleIds.has(box.value))
          .map((box) => box.value),
      );
    document.addEventListener("change", read);
    window.addEventListener("pageshow", read);
    read();
    return () => {
      document.removeEventListener("change", read);
      window.removeEventListener("pageshow", read);
    };
  }, [visibleIds]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  function clearSelection() {
    document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="splitId"]').forEach((box) => {
      if (box.form?.id !== "commission-form") return;
      box.checked = false;
    });
    const all = document.querySelector<HTMLInputElement>('#commission-form input[aria-label="Select all"]');
    if (all) all.checked = false;
    setSelected([]);
  }

  async function copyStatement() {
    if (exportRows.length === 0) {
      setToast("Nothing to copy.");
      return;
    }
    await navigator.clipboard.writeText(commissionStatement(person, exportRows));
    setToast("Statement copied.");
  }

  async function exportFile(format: "csv" | "xlsx") {
    if (exportRows.length === 0) {
      setToast("Nothing to export.");
      return;
    }
    if (format === "csv") {
      downloadBlob(new Blob([commissionCsv(exportRows)], { type: "text/csv;charset=utf-8" }), `ACK commissions ${person} ${today}.csv`);
      return;
    }
    const response = await fetch("/api/guias/commissions/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: exportRows.map((row) => row.splitId), person }),
    });
    if (!response.ok) {
      setToast("The Excel file could not be made.");
      return;
    }
    downloadBlob(await response.blob(), `ACK commissions ${person} ${today}.xlsx`);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="AWB, Inv #, client, airline…"
          aria-label="Search commissions"
          className="h-10 w-64"
        />
        <Button type="button" variant="outline" size="sm" onClick={copyStatement}>
          Copy statement
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => exportFile("csv")}>
          Export CSV
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => exportFile("xlsx")}>
          Export Excel
        </Button>
      </div>

      <form id="commission-form" action={markCommissions} className="space-y-3">
        <input type="hidden" name="person" value={person} />
        <input type="hidden" name="returnTo" value={returnTo} />
        <input type="hidden" name="paidOn" value={paidOn} />
        {selectedRows.length > 0 ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-primary bg-card p-3 text-sm">
            <span className="font-medium">
              {selectedRows.length} selected · {usd(selectedTotal)}
            </span>
            <Button type="button" variant="outline" size="sm" onClick={clearSelection}>
              Clear
            </Button>
            <label className="flex items-center gap-2">
              Paid on
              <Input type="date" value={paidOn} onChange={(event) => setPaidOn(event.target.value)} aria-label="Paid on" className="h-8 w-40" />
            </label>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card p-3 text-sm">
          <span className="text-muted-foreground">
            {visible.length} commissions · {usd(shownTotal)}
          </span>
          {selectedRows.length === 0 ? (
            <label className="flex items-center gap-2">
              Paid on
              <Input type="date" value={paidOn} onChange={(event) => setPaidOn(event.target.value)} aria-label="Paid on" className="h-8 w-40" />
            </label>
          ) : null}
          <Button type="submit" name="mode" value="paid" size="sm">
            Mark commissions as paid
          </Button>
          <Button type="submit" name="mode" value="unpaid" variant="outline" size="sm">
            Mark as unpaid
          </Button>
          <span className="text-xs text-muted-foreground">Paid means ACK paid the person. Whether the client paid the invoice is marked in the Client paid column.</span>
        </div>
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="border-b border-border text-xs uppercase tracking-[0.12em] text-muted-foreground">
              <tr>
                <th className="w-8 px-1 py-2">
                  <span className="sr-only">Detail</span>
                </th>
                <th className="px-3 py-2">
                  <SelectAll formId="commission-form" name="splitId" />
                </th>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">AWB</th>
                <th className="px-3 py-2">Client</th>
                <th className="px-3 py-2">Inv #</th>
                <th className="px-3 py-2">Client paid</th>
                <th className="px-3 py-2 text-right">Profit</th>
                <th className="px-3 py-2 text-right">%</th>
                <th className="px-3 py-2 text-right">Commission</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-3 py-6 text-muted-foreground">
                    Nothing here for this filter.
                  </td>
                </tr>
              ) : (
                visible.map((row) => (
                  <CommissionRow key={row.splitId} columns={11} invoice={row.invoice} shipment={row.shipment} splits={row.splits}>
                    <td className="px-3 py-2">
                      <input type="checkbox" name="splitId" value={row.splitId} aria-label={`Select ${row.awb}`} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{shortDate(new Date(`${row.date}T00:00:00.000Z`))}</td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">{row.awb}</td>
                    <td className="px-3 py-2">{row.client}</td>
                    <td className="px-3 py-2">{row.invoiceNo}</td>
                    <td className="px-3 py-2">
                      <button
                        type="submit"
                        formNoValidate
                        formAction={async () => {
                          const data = new FormData();
                          data.set("id", row.shipmentId);
                          data.set("paid", row.clientPaid ? "0" : "1");
                          data.set("returnTo", returnTo);
                          await setClientPaid(data);
                        }}
                        title={row.clientPaid ? "The client paid this invoice. Click to mark it open." : "Click when the client pays this invoice."}
                        className={`rounded-full px-2 py-0.5 text-xs ${row.clientPaid ? "bg-[#e7f6ec] text-[#14532d]" : "bg-secondary"}`}
                      >
                        {row.clientPaid ? "Paid" : "Open"}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-right">{usd(row.profit)}</td>
                    <td className="px-3 py-2 text-right">{row.pct}%</td>
                    <td className="px-3 py-2 text-right font-medium">{usd(row.commission)}</td>
                    <td className="px-3 py-2">{row.paid ? "Paid" : "Owed"}</td>
                  </CommissionRow>
                ))
              )}
            </tbody>
          </table>
        </div>
      </form>
      {toast ? <p className="fixed bottom-4 right-4 z-50 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground shadow">{toast}</p> : null}
    </div>
  );
}
