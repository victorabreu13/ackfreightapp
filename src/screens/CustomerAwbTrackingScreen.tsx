import { goBackOrHome } from "../navigation/goBackOrHome";
import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { useAuth } from "../context/AuthContext";
import { getMyAwbTracking } from "../services/kopeFeed";
import { subscribeToCustomerTripRequests } from "../services/tripRequests";
import { TripRequest } from "../types";
import {
  CLIENT_TIMELINE,
  ClientAwb,
  clientAwbsFromRequests,
  FeedAwbRow,
  mergeAwbRows,
} from "../utils/awbTracking";
import { awbKey } from "../utils/duplicateAwb";
import { stageInfo, TripStage } from "../utils/tripStatus";

const FILTERS: { key: TripStage | "all"; label: string }[] = [
  { key: "all", label: "All" },
  { key: "requested", label: "Requested" },
  { key: "assigned", label: "Assigned" },
  { key: "to_pickup", label: "To Pickup" },
  { key: "in_transit", label: "In Transit" },
  { key: "delivered", label: "Delivered" },
];

function matches(row: ClientAwb, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const key = awbKey(query);
  if (key.length >= 3 && row.key.includes(key)) return true;
  return [row.awbNumber, row.endCustomer, row.from, row.to, row.flight, row.origin, row.driverName]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function Timeline({ stage }: { stage: TripStage }) {
  if (stage === "cancelled") {
    return <Text style={styles.cancelled}>Cancelled</Text>;
  }
  const current = CLIENT_TIMELINE.indexOf(stage);
  return (
    <View style={styles.timeline}>
      {CLIENT_TIMELINE.map((step, index) => {
        const on = current >= 0 && index <= current;
        const info = stageInfo(step);
        const label = step === "in_transit" ? "In Transit" : info.short;
        return (
          <View key={step} style={styles.step}>
            <View style={[styles.dot, { backgroundColor: on ? info.color : "#e2e8f0" }]} />
            <Text style={[styles.stepLabel, on && { color: info.color, fontWeight: "800" }]}>{label}</Text>
          </View>
        );
      })}
    </View>
  );
}

export default function CustomerAwbTrackingScreen({ navigation }: any) {
  const { user } = useAuth();
  const [requests, setRequests] = useState<TripRequest[]>([]);
  const [extra, setExtra] = useState<FeedAwbRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TripStage | "all">("all");

  useEffect(() => {
    if (!user) return;
    const unsubscribe = subscribeToCustomerTripRequests(
      user.uid,
      (data) => {
        setRequests(data);
        setError(null);
        setLoading(false);
      },
      (err) => {
        setError(err.message);
        setLoading(false);
      }
    );
    return unsubscribe;
  }, [user]);

  useEffect(() => {
    let cancelled = false;
    getMyAwbTracking()
      .then((result) => {
        if (!cancelled) setExtra(result.awbs || []);
      })
      .catch(() => {
        // Own trip requests still show. A missing function just means no extra rows.
      });
    return () => {
      cancelled = true;
    };
  }, [user]);

  const rows = useMemo(() => {
    const merged = mergeAwbRows(clientAwbsFromRequests(requests), extra);
    return merged.filter((row) => (filter === "all" || row.stage === filter) && matches(row, query));
  }, [requests, extra, filter, query]);

  return (
    <View style={styles.container}>
      <TouchableOpacity style={styles.backButton} onPress={() => goBackOrHome(navigation)}>
        <Text style={styles.backButtonText}>‹ Back</Text>
      </TouchableOpacity>
      <Text style={styles.title}>Track AWBs</Text>
      <Text style={styles.subtitle}>Where your freight is, from the trip itself</Text>

      <TextInput
        style={[styles.searchInput, Platform.OS === "web" && styles.searchInputWeb]}
        placeholder="Search by AWB #"
        value={query}
        onChangeText={setQuery}
        autoCapitalize="characters"
      />
      <View style={styles.filterRow}>
        {FILTERS.map((item) => (
          <TouchableOpacity
            key={item.key}
            style={[styles.filterButton, filter === item.key && styles.filterButtonActive]}
            onPress={() => setFilter(item.key)}
          >
            <Text style={[styles.filterButtonText, filter === item.key && styles.filterButtonTextActive]}>
              {item.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {error ? (
        <Text style={styles.error}>Error loading AWBs: {error}</Text>
      ) : loading ? (
        <ActivityIndicator style={{ marginTop: 40 }} />
      ) : rows.length === 0 ? (
        <Text style={styles.empty}>
          {query.trim() || filter !== "all"
            ? "No AWB matches that."
            : "No AWBs yet. Pickups requested for your account show up here."}
        </Text>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(item) => item.key}
          contentContainerStyle={{ paddingBottom: 24 }}
          renderItem={({ item }) => {
            const info = stageInfo(item.stage === "cancelled" ? "cancelled" : item.stage);
            const body = (
              <View style={styles.card}>
                <View style={styles.cardHeader}>
                  <Text style={styles.awb}>{item.awbNumber}</Text>
                  <View style={[styles.badge, { backgroundColor: info.color }]}>
                    <Text style={styles.badgeText}>{info.label}</Text>
                  </View>
                </View>
                {!!item.endCustomer && <Text style={styles.endCustomer}>{item.endCustomer}</Text>}
                <Text style={styles.route}>
                  {item.from} → {item.to}
                </Text>
                <Text style={styles.meta}>
                  {item.tripDate}
                  {item.pickupTime ? ` · ${item.pickupTime}` : ""} · {item.pieces} {item.type} ·{" "}
                  {item.kilograms.toLocaleString("en-US", { maximumFractionDigits: 1 })} kg
                </Text>
                <Text style={styles.meta}>
                  {item.driverName ? `Driver: ${item.driverName}` : "Not assigned yet"}
                  {item.flight ? ` · ${item.flight}` : ""}
                  {item.origin ? ` · ${item.origin}` : ""}
                </Text>
                <Timeline stage={item.stage} />
              </View>
            );
            if (!item.requestId) return body;
            return (
              <TouchableOpacity
                onPress={() => {
                  const request = requests.find((r) => r.id === item.requestId);
                  if (request) navigation.navigate("TripRequestDetail", { request });
                }}
              >
                {body}
              </TouchableOpacity>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#f5f6fa", paddingTop: 60, paddingHorizontal: 20 },
  backButton: { marginBottom: 14, alignSelf: "flex-start" },
  backButtonText: { color: "#1d4ed8", fontWeight: "700", fontSize: 16 },
  title: { fontSize: 22, fontWeight: "800", color: "#111" },
  subtitle: { fontSize: 13, color: "#666", marginBottom: 10 },
  searchInput: {
    backgroundColor: "#fff",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#ddd",
    paddingVertical: 10,
    paddingHorizontal: 14,
    fontSize: 14,
    marginTop: 4,
  },
  searchInputWeb: { width: "25%" as any, minWidth: 160 },
  filterRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 10, marginBottom: 8 },
  filterButton: {
    backgroundColor: "#fff",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#ddd",
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  filterButtonActive: { backgroundColor: "#1d4ed8", borderColor: "#1d4ed8" },
  filterButtonText: { color: "#333", fontWeight: "600", fontSize: 13 },
  filterButtonTextActive: { color: "#fff" },
  empty: { textAlign: "center", color: "#888", marginTop: 40, paddingHorizontal: 20 },
  error: { textAlign: "center", color: "#c0392b", marginTop: 40, paddingHorizontal: 20 },
  card: { backgroundColor: "#fff", borderRadius: 12, padding: 14, marginVertical: 6 },
  cardHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  awb: { fontSize: 16, fontWeight: "800", color: "#111", flexShrink: 1 },
  badge: { borderRadius: 12, paddingVertical: 3, paddingHorizontal: 10 },
  badgeText: { color: "#fff", fontSize: 11, fontWeight: "700" },
  endCustomer: { fontSize: 13, fontWeight: "700", color: "#1d4ed8", marginTop: 6 },
  route: { fontSize: 14, color: "#333", marginTop: 4 },
  meta: { fontSize: 12, color: "#64748b", marginTop: 4 },
  timeline: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 12 },
  step: { alignItems: "center", minWidth: 64 },
  dot: { width: 10, height: 10, borderRadius: 5, marginBottom: 4 },
  stepLabel: { fontSize: 10, color: "#94a3b8", fontWeight: "600", textAlign: "center" },
  cancelled: { marginTop: 12, color: "#b91c1c", fontWeight: "800" },
});
