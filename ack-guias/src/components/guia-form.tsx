"use client";

import { Fragment, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { OtherChargesEditor } from "@/components/other-charges-editor";
import { GuiaLookupInput, type LookupType } from "@/components/guia-lookup-input";
import { Input } from "@/components/ui/input";
import { TruckerInput } from "@/components/trucker-input";
import { Label } from "@/components/ui/label";
import { FACE_AGENTS } from "@/lib/guias/face-agents";
import { isLithiumPi, LITHIUM_TYPES, onlyLithiumUn, parseLithiumTypes } from "@/lib/guias/dg";
import type { GuiaValues } from "@/lib/guias/extract";
import { ROUNDED_GUIA_FIELDS, roundUpText } from "@/lib/guias/round-up";
import { saveGuia, saveNewGuia } from "@/server/guia-actions";

const FIELDS: Array<{ key: keyof GuiaValues; label: string; area?: boolean; hint?: string }> = [
  { key: "client", label: "Client" },
  { key: "shipper", label: "Shipper" },
  { key: "shipperAddress", label: "Shipper address", area: true },
  { key: "consignee", label: "Consignee" },
  { key: "consigneeAddress", label: "Consignee address", area: true },
  { key: "notify", label: "Notify" },
  { key: "notifyAddress", label: "Notify address", area: true },
  { key: "origin", label: "Origin" },
  { key: "destination", label: "Destination" },
  { key: "flightNumber", label: "Flight" },
  { key: "flightDate", label: "Flight date" },
  { key: "pieces", label: "Pieces" },
  { key: "chargeableKg", label: "Chargeable kg" },
  {
    key: "rate",
    label: "Rate printed on the AWB (per kg, optional)",
    hint: "Prints in the Rate / Charge column and the total is rate x chargeable kg. It is not the rate billed to the client; that one is set under Clients and rates.",
  },
  { key: "grossKg", label: "Gross kg (optional, not billed)" },
  { key: "goods", label: "Goods description", area: true },
  { key: "handling", label: "Special handling", area: true },
  {
    key: "aesItn",
    label: "AES ITN (optional)",
    hint: "Prints in the Nature of Goods after the last line of the goods description, ITN: once, then each number on its own line. Separate several with commas. Leave it blank and NO EEI REQ 30.37A is added to the Nature of Goods instead.",
  },
  { key: "hawb", label: "HAWB (optional, on labels)" },
];

/** Fields that search the directory while typing. Shippers and consignees also fill their address. */
const LOOKUP: Partial<Record<keyof GuiaValues, { type: LookupType; addressKey?: keyof GuiaValues }>> = {
  client: { type: "client" },
  shipper: { type: "shipper", addressKey: "shipperAddress" },
  consignee: { type: "consignee", addressKey: "consigneeAddress" },
  notify: { type: "notify", addressKey: "notifyAddress" },
};

export function GuiaForm({
  mode,
  id,
  values,
  review,
  snippets,
  note,
  truckerName = "",
  pickupTruckerName = "",
  pickupNotes = "",
  truckers = [],
  truckerPhone = "",
  driverName = "",
  seal = "",
  aircraft = "",
  screened = false,
  awbOptions = [],
  carrierOptions = [],
  carrierId = "",
  faceAgentKey = "",
  bookedBy = "",
  dgSpotRate = "",
  unFee = "",
}: {
  mode: "new" | "edit";
  id?: string;
  values: GuiaValues;
  review: string[];
  snippets: Partial<Record<string, string>>;
  note?: string;
  truckerName?: string;
  /** Who did the pickup, for the pickup order. Empty means the trucker. */
  pickupTruckerName?: string;
  /** Notes that print in the Notes box of the pickup order. */
  pickupNotes?: string;
  /** The providers of the accounting, suggested in the Trucker fields. */
  truckers?: string[];
  truckerPhone?: string;
  driverName?: string;
  seal?: string;
  /** "pax" or "cargo", which TSA letter the AWB carries. Empty on an AWB that has none picked yet. */
  aircraft?: string;
  /** Screened cargo carries the CCSF and the CCSP. */
  screened?: boolean;
  /** Airline prefixes with the numbers left in stock. Only the new AWB form offers them. */
  awbOptions?: Array<{ prefix: string; airline: string; left: number }>;
  /** The carriers of the list, for the Carrier field that follows Destination. */
  carrierOptions?: Array<{ id: string; label: string }>;
  carrierId?: string;
  /** The company in the Issuing Carrier's Agent box. Empty is ACK TEAM LLC. */
  faceAgentKey?: string;
  bookedBy?: string;
  dgSpotRate?: string;
  unFee?: string;
}) {
  const [carrier, setCarrier] = useState(carrierId);
  const [agent, setAgent] = useState(faceAgentKey);
  const [paste, setPaste] = useState("");
  // The instructions box stays closed until the team wants it, so it takes no room when it is not used.
  const [showInstructions, setShowInstructions] = useState(false);
  const [draft, setDraft] = useState(values);
  // All BUP cargo is screened, so checking BUP checks Screened too; Screened can still be set without BUP.
  const [screenedOn, setScreenedOn] = useState(screened || values.bup === "1");
  const [flags, setFlags] = useState<string[]>(review);
  const [sources, setSources] = useState(snippets);
  const [banner, setBanner] = useState(note ?? "");
  const [busy, setBusy] = useState(false);
  const [extractError, setExtractError] = useState("");

  const reviewSet = useMemo(() => new Set(flags), [flags]);
  const lithiumChecked: string[] = parseLithiumTypes(draft.lithiumPi);

  function update(key: keyof GuiaValues, value: string) {
    setDraft((current) => ({ ...current, [key]: value }));
    if (value.trim()) setFlags((current) => current.filter((field) => field !== key));
  }

  function clearFlag(key: string) {
    setFlags((current) => current.filter((field) => field !== key));
  }

  async function extract() {
    setBusy(true);
    setExtractError("");
    try {
      const response = await fetch("/api/guias/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: paste }),
      });
      const body = (await response.json()) as {
        error?: string;
        values?: GuiaValues;
        review?: string[];
        snippets?: Partial<Record<string, string>>;
        note?: string;
      };
      if (!response.ok || !body.values) {
        setExtractError(body.error || "Extract failed.");
        return;
      }
      setDraft(body.values);
      setFlags(body.review ?? []);
      setSources(body.snippets ?? {});
      setBanner(body.note || "Check every highlighted field. Nothing uncertain was kept.");
    } catch {
      setExtractError("Extract failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form action={mode === "new" ? saveNewGuia : saveGuia} className="space-y-6">
      {id ? <input type="hidden" name="id" value={id} /> : null}
      <input type="hidden" name="review" value={flags.join(",")} />
      <input type="hidden" name="snippetJson" value={JSON.stringify(sources)} />
      {!showInstructions ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" onClick={() => setShowInstructions(true)}>
            Add client instructions
          </Button>
          {banner ? <p className="text-sm text-muted-foreground">{banner}</p> : null}
        </div>
      ) : (
      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-2xl">Client instructions</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Paste the email or the instructions. Extract leaves unsure fields empty and marks them for review.
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setShowInstructions(false)}>
            Hide
          </Button>
        </div>
        <textarea
          value={paste}
          onChange={(event) => setPaste(event.target.value)}
          rows={8}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          placeholder="From: client@example.com"
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" onClick={extract} disabled={busy || !paste.trim()}>
            {busy ? "Extracting" : "Extract"}
          </Button>
          {extractError ? <p className="text-sm text-stuck">{extractError}</p> : null}
        </div>
        {banner ? <p className="text-sm text-muted-foreground">{banner}</p> : null}
      </section>
      )}
      {flags.length ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
          <p className="text-sm text-amber-900">Some fields are under review. They do not stop you from issuing.</p>
          <Button type="button" variant="outline" onClick={() => setFlags([])}>
            Confirm all
          </Button>
        </div>
      ) : null}
      <section className="grid gap-4 md:grid-cols-2">
        {FIELDS.map((field) => {
          const flagged = reviewSet.has(field.key);
          return (
            <Fragment key={field.key}>
            <div className={field.area ? "md:col-span-2 space-y-1.5" : "space-y-1.5"}>
              <Label htmlFor={field.key}>{field.label}</Label>
              {field.area ? (
                <textarea
                  id={field.key}
                  name={field.key}
                  rows={3}
                  value={draft[field.key]}
                  onChange={(event) => update(field.key, event.target.value)}
                  className={`w-full rounded-md border bg-background px-3 py-2 text-sm ${flagged ? "border-amber-500 bg-amber-50" : "border-input"}`}
                />
              ) : LOOKUP[field.key] ? (
                <GuiaLookupInput
                  id={field.key}
                  name={field.key}
                  required={field.key === "client"}
                  type={LOOKUP[field.key]!.type}
                  value={draft[field.key]}
                  client={draft.client}
                  onChange={(value) => update(field.key, value)}
                  onPick={(item) => {
                    update(field.key, item.name);
                    const addressKey = LOOKUP[field.key]?.addressKey;
                    if (addressKey && item.address) update(addressKey, item.address);
                  }}
                  className={flagged ? "border-amber-500 bg-amber-50" : ""}
                />
              ) : (
                <Input
                  id={field.key}
                  name={field.key}
                  value={draft[field.key]}
                  onChange={(event) => update(field.key, event.target.value)}
                  onBlur={ROUNDED_GUIA_FIELDS.has(field.key) ? () => update(field.key, roundUpText(draft[field.key])) : undefined}
                  className={flagged ? "border-amber-500 bg-amber-50" : ""}
                />
              )}
              {flagged ? (
                <label className="flex items-center gap-2 text-xs text-amber-800">
                  <input
                    type="checkbox"
                    checked
                    onChange={(event) => {
                      if (!event.target.checked) clearFlag(field.key);
                    }}
                  />
                  Needs review
                </label>
              ) : null}
              {field.hint ? <p className="text-xs text-muted-foreground">{field.hint}</p> : null}
              {sources[field.key] ? <p className="text-xs text-muted-foreground">Source: {sources[field.key]}</p> : null}
            </div>
            {field.key === "destination" ? (
              <div className="space-y-1.5">
                <Label htmlFor="carrierId">Carrier</Label>
                <select
                  id="carrierId"
                  name="carrierId"
                  value={carrier}
                  onChange={(event) => setCarrier(event.target.value)}
                  className="block h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">Automatic (by the AWB prefix)</option>
                  {carrierOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">
                  Prints in By First Carrier and, with its address, under Issued By. The list is under Recursos, Carriers.
                </p>
                <Label htmlFor="faceAgent" className="block pt-2">Issuing carrier&apos;s agent</Label>
                <select
                  id="faceAgent"
                  name="faceAgent"
                  value={agent}
                  onChange={(event) => setAgent(event.target.value)}
                  className="block h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">ACK TEAM LLC</option>
                  {FACE_AGENTS.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.name}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">Changes only the agent box of the printed AWB.</p>
              </div>
            ) : null}
            </Fragment>
          );
        })}
        <div className="space-y-1.5">
          <Label htmlFor="bookedBy">Booked by</Label>
          <Input id="bookedBy" name="bookedBy" defaultValue={bookedBy} placeholder="Who made the booking" />
          <p className="text-xs text-muted-foreground">Required to issue the AWB. A client marked Por confirmar cannot be issued.</p>
        </div>
        <div className="space-y-3 rounded-md border border-border p-3 md:col-span-2">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="dg" value="1" checked={draft.dg === "1"} onChange={(event) => update("dg", event.target.checked ? "1" : "")} />
            DG / Dangerous goods
          </label>
          {draft.dg === "1" ? (
            <div className="space-y-1.5">
              <Label htmlFor="unNumbers">UN</Label>
              <Input id="unNumbers" name="unNumbers" required value={draft.unNumbers} onChange={(event) => update("unNumbers", event.target.value)} placeholder="UN3481, UN1950" />
              <p className="text-xs text-muted-foreground">
                Prints in Handling Information: Dangerous Goods as per associated DGD. The DGD comes from the shipper. Several UN numbers can go in the same field.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="dgSpotRate">Confirmed DG or SPOT rate ($ per kg)</Label>
                  <Input id="dgSpotRate" name="dgSpotRate" inputMode="decimal" defaultValue={dgSpotRate} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="unFee">UN fee ($)</Label>
                  <Input id="unFee" name="unFee" inputMode="decimal" defaultValue={unFee} placeholder="Uses the company default" />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">A DG shipment does not take the contract rate. The confirmed DG or SPOT rate is required to issue it, and the UN fee is added to the invoice.</p>
              <label className="flex items-center gap-2 pt-1 text-sm font-medium">
                <input type="checkbox" name="cao" value="1" checked={draft.cao === "1"} onChange={(event) => update("cao", event.target.checked ? "1" : "")} />
                Cargo Aircraft Only (CAO)
              </label>
              <p className="text-xs text-muted-foreground">Prints &quot;- CAO&quot; next to Dangerous Goods as per associated DGD.</p>
              {onlyLithiumUn(draft.unNumbers) ? (
                <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Lithium batteries under Section II do not ship with a DGD. If these are Section II, uncheck DG and use the lithium Section II option below. Keep DG only for Section IA or IB.
                </p>
              ) : null}
            </div>
          ) : null}
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Lithium batteries (they mark the Lithium Battery Letter)</legend>
            {(["II", "IB"] as const).map((section) => (
              <div key={section} className="space-y-1">
                <p className="text-xs uppercase tracking-[0.12em] text-muted-foreground">{section === "II" ? "Section II (no DGD)" : "Section IB (carries a DGD)"}</p>
                <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
                  {LITHIUM_TYPES.filter((type) => type.section === section).map((type) => (
                    <label key={type.code} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        name="lithiumPi"
                        value={type.code}
                        checked={lithiumChecked.includes(type.code)}
                        onChange={(event) =>
                          update(
                            "lithiumPi",
                            LITHIUM_TYPES.filter((item) => (item.code === type.code ? event.target.checked : lithiumChecked.includes(item.code)))
                              .map((item) => item.code)
                              .join(","),
                          )
                        }
                      />
                      {type.short}
                    </label>
                  ))}
                </div>
              </div>
            ))}
            {isLithiumPi(draft.lithiumPi) ? (
              <p className="text-xs text-muted-foreground">
                Section II carries no DGD. Each Section II type checked prints in the Nature of Goods, after the description and before the ITN, as Lithium ion/metal batteries in compliance with Section II of PI…, and all are marked on the Lithium Battery Letter.
              </p>
            ) : null}
          </fieldset>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="bup" value="1" checked={draft.bup === "1"} onChange={(event) => {
                update("bup", event.target.checked ? "1" : "");
                if (event.target.checked) setScreenedOn(true);
              }} />
            BUP (unit load device)
          </label>
          {draft.bup === "1" ? (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">The shipment checklist will list the CCSF, the CCSP and the ULD Distribution.</p>
              <Label htmlFor="bupItems">BUP items and pieces</Label>
              <textarea
                id="bupItems"
                name="bupItems"
                rows={3}
                value={draft.bupItems}
                onChange={(event) => update("bupItems", event.target.value)}
                placeholder="AKE 12345 - 20 PCS, PMC 40106 - 15 PCS"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Separate with commas: each item prints on its own line of the Nature of Goods, below the AES ITN.
              </p>
            </div>
          ) : null}
        </div>
        <div className="space-y-2 rounded-md border border-border p-3 md:col-span-2">
          <Label>Other Charges</Label>
          <OtherChargesEditor value={draft.otherCharges} onChange={(next) => update("otherCharges", next)} />
          <p className="text-xs text-muted-foreground">Each line prints under the other in the Other Charges box of the AWB, and the total is added to Total Prepaid.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="issuingCompany">Issuing company</Label>
          <input type="hidden" name="issuingCompany" value="ack" />
          <p id="issuingCompany" className="flex h-9 items-center rounded-md border border-input bg-muted px-3 text-sm">
            ACK TEAM LLC
          </p>
        </div>
      </section>
      <section className="space-y-3 rounded-md border border-border p-3">
        <div>
          <h2 className="font-display text-2xl">AWB documents</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Only the documents this cargo needs are generated. Always: the AWB, the battery letter and the delivery order. With DG the signed DGD is added.
          </p>
        </div>
        <div className="flex flex-wrap gap-x-8 gap-y-3">
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">Aircraft</legend>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input type="radio" name="aircraft" value="pax" defaultChecked={aircraft === "pax"} />
                Pax (TSA letter)
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="aircraft" value="cargo" defaultChecked={aircraft === "cargo" || (mode === "new" && !aircraft)} />
                Cargo aircraft (TSA unknown shipper)
              </label>
            </div>
            {mode === "edit" && !aircraft ? <p className="text-xs text-muted-foreground">Not chosen: the AWB shows both TSA letters.</p> : null}
          </fieldset>
          <label className="flex items-center gap-2 self-end text-sm font-medium">
            <input type="checkbox" name="screened" value="1" checked={screenedOn} onChange={(event) => setScreenedOn(event.target.checked)} />
            Screened (CCSF and CCSP)
          </label>
        </div>
      </section>
      <section className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
        <div className="space-y-1.5">
          <Label htmlFor="pickupTruckerName">Pickup trucker</Label>
          <TruckerInput id="pickupTruckerName" name="pickupTruckerName" defaultValue={pickupTruckerName} names={truckers} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="truckerName">Trucker (delivery)</Label>
          <TruckerInput id="truckerName" name="truckerName" defaultValue={truckerName} names={truckers} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="truckerPhone">Trucker phone</Label>
          <Input id="truckerPhone" name="truckerPhone" defaultValue={truckerPhone} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="driverName">Driver name</Label>
          <Input id="driverName" name="driverName" defaultValue={driverName} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="seal">Seal (optional)</Label>
          <Input id="seal" name="seal" defaultValue={seal} />
        </div>
        <div className="space-y-1.5 md:col-span-2 lg:col-span-5">
          <Label htmlFor="pickupNotes">Pickup order notes</Label>
          <textarea
            id="pickupNotes"
            name="pickupNotes"
            rows={2}
            defaultValue={pickupNotes}
            placeholder="Pickup instructions: contact, dock, schedule…"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
          <p className="text-xs text-muted-foreground">Prints in the Notes box of the pickup order. A pickup request fills it with its Notas.</p>
        </div>
      </section>
      {mode === "new" ? (
        <section className="space-y-3 rounded-md border border-border p-3">
          <div>
            <h2 className="font-display text-2xl">Assign AWB now (optional)</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Reserves the number from stock when saving. The AWB draft, the labels and the Folder Label already print with that number, and the same one is used when issuing.
            </p>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="assignPrefix">Airline prefix stock</Label>
              <select id="assignPrefix" name="assignPrefix" defaultValue="" className="block h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
                <option value="">Do not assign yet</option>
                {awbOptions.map((row) => (
                  <option key={row.prefix} value={row.prefix}>
                    {row.prefix} {row.airline} ({row.left} left)
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="assignAwb">Or a number in stock</Label>
              <Input id="assignAwb" name="assignAwb" placeholder="123-12345675" className="font-mono" />
            </div>
          </div>
        </section>
      ) : null}
      <Button type="submit">{mode === "new" ? "Save draft" : "Save AWB"}</Button>
    </form>
  );
}
