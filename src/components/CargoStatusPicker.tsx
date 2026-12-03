import React, { useEffect, useState } from "react";
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { setCargoStatus } from "../services/tripRequests";
import { CARGO_STATUS_LABELS, CargoStatus, CargoStatusEntry, TripRequest } from "../types";
import { notify } from "../utils/alert";
import { awbKey } from "../utils/duplicateAwb";

const COLORS: Record<CargoStatus, { bg: string; text: string }> = {
  departed: { bg: "#e8edff", text: "#1d4ed8" },
  in_route: { bg: "#fef3c7", text: "#92400e" },
  arrived: { bg: "#ede9fe", text: "#6d28d9" },
  ready_for_pickup: { bg: "#dcfce7", text: "#166534" },
};

const OPTIONS = Object.keys(CARGO_STATUS_LABELS) as CargoStatus[];

// The cargo status next to an AWB. With `editable` it opens a list to change it;
// otherwise it only shows what was set (nothing when there is none).
export default function CargoStatusPicker({
  request,
  awbNumber,
  editable,
}: {
  request: TripRequest;
  awbNumber: string;
  editable?: boolean;
}) {
  const saved = request.cargoStatus?.[awbKey(awbNumber)] ?? null;
  // What was just saved here, for screens that don't listen for live changes.
  const [mine, setMine] = useState<CargoStatusEntry | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => setMine(undefined), [saved?.status, saved?.updatedAt]);
  const entry = mine === undefined ? saved : mine;

  const choose = async (status: CargoStatus | "") => {
    setOpen(false);
    if (status === (entry?.status ?? "")) return;
    setSaving(true);
    try {
      const result = await setCargoStatus(request.id, awbNumber, status);
      setMine(result.value);
    } catch (e: any) {
      notify("Couldn't save the status", e?.message ?? "Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  if (!editable && !entry) return null;
  const color = entry ? COLORS[entry.status] : { bg: "#fff", text: "#475569" };
  const label = entry ? CARGO_STATUS_LABELS[entry.status] : "Set status";
  const when = entry
    ? new Date(entry.updatedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";

  return (
    <View style={styles.wrap}>
      {saving ? (
        <ActivityIndicator size="small" color="#1d4ed8" />
      ) : (
        <TouchableOpacity
          style={[styles.chip, { backgroundColor: color.bg }, !entry && styles.chipEmpty]}
          disabled={!editable}
          onPress={() => setOpen(true)}
          accessibilityLabel={`Cargo status of ${awbNumber}: ${label}`}
        >
          <Text style={[styles.chipText, { color: color.text }]}>
            {label}
            {editable ? " ▾" : ""}
          </Text>
        </TouchableOpacity>
      )}
      {!!when && <Text style={styles.when}>{when}</Text>}

      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <TouchableOpacity style={styles.overlay} activeOpacity={1} onPress={() => setOpen(false)}>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Status of {awbNumber}</Text>
            {OPTIONS.map((s) => (
              <TouchableOpacity key={s} style={styles.option} onPress={() => choose(s)}>
                <Text style={styles.optionText}>
                  {entry?.status === s ? "✓ " : ""}
                  {CARGO_STATUS_LABELS[s]}
                </Text>
              </TouchableOpacity>
            ))}
            {!!entry && (
              <TouchableOpacity style={styles.option} onPress={() => choose("")}>
                <Text style={styles.clearText}>Clear status</Text>
              </TouchableOpacity>
            )}
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: "row", alignItems: "center", gap: 8 },
  chip: { borderRadius: 14, paddingVertical: 6, paddingHorizontal: 12 },
  chipEmpty: { borderWidth: 1, borderColor: "#cbd5e1" },
  chipText: { fontSize: 13, fontWeight: "800" },
  when: { fontSize: 11, color: "#64748b" },
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.4)", justifyContent: "center", alignItems: "center", padding: 24 },
  card: { backgroundColor: "#fff", borderRadius: 12, padding: 12, width: "100%", maxWidth: 320 },
  cardTitle: { fontSize: 14, fontWeight: "800", color: "#111", paddingHorizontal: 8, paddingVertical: 8 },
  option: { paddingVertical: 13, paddingHorizontal: 8, borderTopWidth: 1, borderTopColor: "#eee" },
  optionText: { fontSize: 15, fontWeight: "600", color: "#111" },
  clearText: { fontSize: 15, fontWeight: "600", color: "#c0392b" },
});
