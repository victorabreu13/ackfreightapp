import React, { useState } from "react";
import { ActivityIndicator, Linking, Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { DocSlot, downloadMergedTripDocuments } from "../services/tripRequests";
import { notify } from "../utils/alert";

const TYPES: { slot: DocSlot; label: string }[] = [
  { slot: "awb", label: "AWB" },
  { slot: "loa", label: "Letter of Authorization" },
  { slot: "do", label: "Delivery Order / WFS" },
  { slot: "fee", label: "Import fee / 1F" },
];

export default function MergedPdfModal({
  visible,
  requestIds,
  itemsByRequest,
  quickbooksInvoiceId,
  quickbooksInvoiceNumber,
  onClose,
}: {
  visible: boolean;
  requestIds?: string[];
  itemsByRequest?: Record<string, { awbIndex: number; slot: DocSlot }[]>;
  quickbooksInvoiceId?: string;
  quickbooksInvoiceNumber?: string;
  onClose: () => void;
}) {
  const [slots, setSlots] = useState<DocSlot[]>(TYPES.map((item) => item.slot));
  const [busy, setBusy] = useState(false);

  const toggle = (slot: DocSlot) =>
    setSlots((prev) => (prev.includes(slot) ? prev.filter((item) => item !== slot) : [...prev, slot]));

  const download = async () => {
    if (slots.length === 0) {
      notify("Pick a document type", "Choose at least one type to include in the PDF.");
      return;
    }
    setBusy(true);
    try {
      const result = await downloadMergedTripDocuments({
        requestIds,
        slots,
        itemsByRequest,
        quickbooksInvoiceId,
        quickbooksInvoiceNumber,
      });
      await Linking.openURL(result.url);
      const notes: string[] = [];
      if (result.parts > 1) notes.push(`The file was over 20 MB, so it was split into ${result.parts} parts.`);
      else if (result.compressed) notes.push("The PDF was compressed to stay under 20 MB.");
      if (result.skipped.length > 0) notes.push(`Left out: ${result.skipped.join("; ")}`);
      if (notes.length > 0) notify("PDF ready", notes.join("\n"));
      onClose();
    } catch (e: any) {
      notify("Couldn't prepare the PDF", e?.message ?? "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          <Text style={styles.title}>Descargar en un solo PDF</Text>
          <Text style={styles.hint}>
            One file, in trip order, with each AWB's documents together. If it is over 20 MB it is compressed or split.
          </Text>
          {TYPES.map((item) => (
            <TouchableOpacity key={item.slot} style={styles.row} onPress={() => toggle(item.slot)}>
              <Text style={styles.check}>{slots.includes(item.slot) ? "☑" : "☐"}</Text>
              <Text style={styles.label}>{item.label}</Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity style={styles.primary} onPress={download} disabled={busy}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Download PDF</Text>}
          </TouchableOpacity>
          <TouchableOpacity style={styles.close} onPress={onClose} disabled={busy}>
            <Text style={styles.closeText}>Cancel</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)", alignItems: "center", justifyContent: "center", padding: 20 },
  card: { backgroundColor: "#fff", borderRadius: 14, padding: 18, width: "100%", maxWidth: 400 },
  title: { fontSize: 17, fontWeight: "800", color: "#0f172a" },
  hint: { fontSize: 13, color: "#64748b", marginTop: 6, marginBottom: 10 },
  row: { flexDirection: "row", alignItems: "center", paddingVertical: 10 },
  check: { fontSize: 20, color: "#1d4ed8", marginRight: 10 },
  label: { fontSize: 15, fontWeight: "600", color: "#0f172a" },
  primary: { backgroundColor: "#1d4ed8", borderRadius: 8, paddingVertical: 12, alignItems: "center", marginTop: 8 },
  primaryText: { color: "#fff", fontWeight: "800" },
  close: { paddingVertical: 12, alignItems: "center" },
  closeText: { color: "#64748b", fontWeight: "700" },
});
