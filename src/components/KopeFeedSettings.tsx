import React, { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { dispatchStyles } from "./DispatchUI";
import { KopeFeedConfig, KopeFeedRun, setKopeFeedEnabled, subscribeKopeFeed } from "../services/kopeFeed";
import { notify } from "../utils/alert";

const REASON_LABELS: Record<string, string> = {
  past_pickup: "already picked up or at Kope",
  already_on_request: "already on a trip",
  already_logged: "already on a trip log",
  already_imported: "imported earlier",
  assigned_or_edited: "left alone (assigned or edited)",
  unchanged: "unchanged",
  no_customer: "KOPE LOGISTICS customer missing",
  invalid: "unreadable",
  duplicate_in_feed: "repeated in the feed",
  ambiguous: "on more than one trip",
};

function formatWhen(at?: number): string {
  if (!at) return "";
  return new Date(at).toLocaleString("en-US", { timeZone: "America/New_York" });
}

function describe(run: KopeFeedRun): string {
  if (run.disabled) return `${formatWhen(run.at)} · sync is off`;
  if (run.locked) return `${formatWhen(run.at)} · previous sync still running`;
  const counts = `${run.created || 0} created · ${run.updated || 0} updated · ${run.skipped || 0} skipped`;
  const trips = run.requestsCreated ? ` · ${run.requestsCreated} new trip${run.requestsCreated === 1 ? "" : "s"}` : "";
  return `${formatWhen(run.at)} · ${counts}${trips}`;
}

export default function KopeFeedSettings() {
  const [config, setConfig] = useState<KopeFeedConfig | null>(null);
  const [runs, setRuns] = useState<KopeFeedRun[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    return subscribeKopeFeed(setConfig, setRuns, (err) => console.error("kope feed settings:", err));
  }, []);

  const enabled = config?.enabled === true;

  const toggle = async () => {
    setBusy(true);
    try {
      await setKopeFeedEnabled(!enabled);
    } catch (err: any) {
      notify("Couldn't update the Kope sync", err?.message ?? "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const latest = config?.lastRun || runs[0];
  const reasonText = latest?.reasons
    ? Object.entries(latest.reasons)
        .filter(([, n]) => n > 0)
        .map(([reason, n]) => `${n} ${REASON_LABELS[reason] || reason}`)
        .join(", ")
    : "";

  return (
    <View style={dispatchStyles.section}>
      <Text style={dispatchStyles.sectionTitle}>Kope inbound AWBs</Text>
      <Text style={styles.copy}>
        Every 15 minutes, pull Kope's inbound feed and open a Requested pickup for AWBs that still need a truck and
        are not already on a trip. Pieces, weight, and ETA update only while nobody has assigned or edited the trip.
        Nothing is cancelled automatically.
      </Text>
      {config == null ? (
        <ActivityIndicator style={{ marginTop: 8 }} />
      ) : (
        <View style={styles.row}>
          <Text style={[styles.state, enabled ? styles.on : styles.off]}>{enabled ? "On" : "Off"}</Text>
          <TouchableOpacity style={[styles.button, enabled && styles.buttonOff]} onPress={toggle} disabled={busy}>
            <Text style={styles.buttonText}>{busy ? "Saving…" : enabled ? "Turn off" : "Turn on"}</Text>
          </TouchableOpacity>
        </View>
      )}
      {!!latest && <Text style={styles.run}>{describe(latest)}</Text>}
      {!!latest?.error && <Text style={styles.error}>{latest.error}</Text>}
      {!!reasonText && <Text style={styles.reasons}>{reasonText}</Text>}
      {runs.length > 1 && (
        <View style={{ marginTop: 8 }}>
          {runs.slice(0, 5).map((run) => (
            <Text key={run.at} style={styles.history}>
              {describe(run)}
              {run.ok ? "" : " · failed"}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  copy: { color: "#64748b", fontSize: 13, lineHeight: 18, marginBottom: 10 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  state: { fontWeight: "800", fontSize: 15 },
  on: { color: "#15803d" },
  off: { color: "#64748b" },
  button: { backgroundColor: "#1d4ed8", borderRadius: 8, paddingVertical: 8, paddingHorizontal: 14 },
  buttonOff: { backgroundColor: "#b91c1c" },
  buttonText: { color: "#fff", fontWeight: "800", fontSize: 13 },
  run: { marginTop: 10, color: "#0f172a", fontSize: 13, fontWeight: "600" },
  error: { marginTop: 4, color: "#b91c1c", fontSize: 13 },
  reasons: { marginTop: 4, color: "#64748b", fontSize: 12 },
  history: { color: "#64748b", fontSize: 12, marginTop: 2 },
});
