"use client";

import { useEffect, useState } from "react";

/**
 * The count of available numbers, how many are ticked in the list, and the Excel download. With nothing ticked the file has all the
 * available numbers of the airline filter; with numbers ticked, only the available ones among them.
 */
export function StockSelection({ formId, availableCount, prefix }: { formId: string; availableCount: number; prefix: string }) {
  const [ticked, setTicked] = useState<Array<{ id: string; available: boolean }>>([]);
  useEffect(() => {
    const read = () =>
      setTicked(
        Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="ids"]'))
          .filter((box) => box.checked && box.form?.id === formId)
          .map((box) => ({ id: box.value, available: box.dataset.status === "available" })),
      );
    // A change bubbles up from a single box, and Select all sends one for each box it ticks.
    document.addEventListener("change", read);
    window.addEventListener("pageshow", read);
    return () => {
      document.removeEventListener("change", read);
      window.removeEventListener("pageshow", read);
    };
  }, [formId]);

  const tickedAvailable = ticked.filter((row) => row.available);
  const params = new URLSearchParams();
  if (tickedAvailable.length > 0) params.set("ids", tickedAvailable.map((row) => row.id).join(","));
  else if (prefix) params.set("prefix", prefix);
  const nothingToDownload = ticked.length > 0 ? tickedAvailable.length === 0 : availableCount === 0;

  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
      <span>
        <span className="font-semibold">{availableCount}</span> available{prefix ? ` (${prefix})` : ""}
      </span>
      <span>
        <span className="font-semibold">{ticked.length}</span> ticked
      </span>
      {nothingToDownload ? (
        <span className="text-xs text-muted-foreground">No available numbers to download.</span>
      ) : (
        <a
          href={`/api/guias/stock/export${params.size ? `?${params}` : ""}`}
          className="inline-flex h-9 items-center rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-secondary"
        >
          {tickedAvailable.length > 0 ? `Download the ${tickedAvailable.length} ticked available (Excel)` : `Download the ${availableCount} available (Excel)`}
        </a>
      )}
    </div>
  );
}
