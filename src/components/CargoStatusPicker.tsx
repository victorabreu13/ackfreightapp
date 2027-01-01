import React, { useEffect, useState } from "react";
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { setCargoStatus } from "../services/tripRequests";
import { CARGO_STATUS_LABELS, CargoStatus, CargoStatusEntry, TripRequest } from "../types";
import { notify } from "../utils/alert";
import { AIRLINE_CARGO_STATUSES, effectiveCargoStatus, followStatusForAwb } from "../utils/cargoFollow";
import { awbKey } from "../utils/duplicateAwb";

const COLORS: Record<CargoStatus, { bg: string; text: string }> = {
  departed: { bg: "#e8edff", text: "#1d4ed8" },
  in_route: { bg: "#fef3c7", text: "#92400e" },
  arrived: { bg: "#ede9fe", text: "#6d28d9" },
  ready_for_pickup: { bg: "#dcfce7", text: "#166534" },
  picked_up: { bg: "#dbeafe", text: "#1d4ed8" },
  delivered: { bg: "#dcfce7", text: "#166534" },
};

// The cargo status next to an AWB. With `editable` it opens a list to change it;
// otherwise it only shows what was set (nothing when there is none). After the
// driver picks the freight up, the chip follows the trip and is no longer edited.
export default function CargoStatusPicker({
  request,
  awbNumber,
  editable,
}: {
  request: TripRequest;
  awbNumber: string;
  editable?: boolean;
}) {
  const follow = followStatusForAwb(request, awbNumber);
  const shown = effectiveCargoStatus(request, awbNumber);
  const saved = request.cargoStatus?.[awbKey(awbNumber)] ?? null;
  // What was just saved here, for screens that don't listen for live changes.
  const [mine, setMine] = useState<CargoStatusEntry | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => setMine(undefined), [saved?.status, saved?.updatedAt, follow]);
  const status = follow ?? (mine === undefined ? shown : mine?.status ?? null);
  const canEdit = !!editable && !follow;

  const choose = async (next: CargoStatus | "") => {
    setOpen(false);
    if (next === (status ?? "")) return;
    setSaving(true);
    try {
      const result = await setCargoStatus(request.id, awbNumber, next);
      setMine(result.value);
    } catch (e: any) {
      notify("Couldn't save the status", e?.message ?? "Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  if (!canEdit && !status) return null;
  const color = status ? COLORS[status] : { bg: "#fff", text: "#475569" };
  const label = status ? CARGO_STATUS_LABELS[status] : "Set status";
  const when = !follow && saved
    ? new Date(saved.updatedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";

  return (
    <View style={styles.wrap}>
      {saving ? (
        <ActivityIndicator size="small" color="#1d4ed8" />
      ) : (
        <TouchableOpacity
          style={[styles.chip, { backgroundColor: color.bg }, !status && styles.chipEmpty]}
          disabled={!canEdit}
          onPress={() => setOpen(true)}
          accessibilityLabel={`Cargo status of ${awbNumber}: ${label}`}
        >
          <Text style={[styles.chipText, { color: color.text }]}>
            {label}
            {canEdit ? " ▾" : ""}
          </Text>
        </TouchableOpacity>
      )}
      {!!when && <Text style={styles.when}>{when}</Text>}

      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <TouchableOpacity style={styles.overlay} activeOpacity={1} onPress={() => setOpen(false)}>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Status of {awbNumber}</Text>
            {AIRLINE_CARGO_STATUSES.map((s) => (
              <TouchableOpacity key={s} style={styles.option} onPress={() => choose(s)}>
                <Text style={styles.optionText}>
                  {status === s ? "✓ " : ""}
                  {CARGO_STATUS_LABELS[s]}
                </Text>
              </TouchableOpacity>
            ))}
            {!!status && (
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
