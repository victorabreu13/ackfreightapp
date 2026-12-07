import { collection, doc, limit, onSnapshot, orderBy, query } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { auth, db, functions } from "../firebase/config";
import { FeedAwbRow } from "../utils/awbTracking";

export interface KopeFeedConfig {
  enabled?: boolean;
  since?: string;
  updatedAt?: number;
  lastRun?: KopeFeedRun;
}

export interface KopeFeedRun {
  at: number;
  ok: boolean;
  disabled?: boolean;
  locked?: boolean;
  created?: number;
  updated?: number;
  skipped?: number;
  requestsCreated?: number;
  feedCount?: number;
  reasons?: Record<string, number>;
  error?: string | null;
  generatedAt?: string | null;
}

async function callWithFreshToken<Req, Res>(name: string, data: Req): Promise<Res> {
  const fn = httpsCallable<Req, Res>(functions, name);
  if (auth.currentUser) await auth.currentUser.getIdToken();
  try {
    return (await fn(data)).data;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "functions/unauthenticated" && auth.currentUser) {
      await auth.currentUser.getIdToken(true);
      return (await fn(data)).data;
    }
    throw err;
  }
}

export function subscribeKopeFeed(
  onConfig: (config: KopeFeedConfig) => void,
  onRuns: (runs: KopeFeedRun[]) => void,
  onError: (error: Error) => void
) {
  const unsubConfig = onSnapshot(
    doc(db, "config", "kopeFeed"),
    (snap) => onConfig(snap.exists() ? (snap.data() as KopeFeedConfig) : {}),
    onError
  );
  const unsubRuns = onSnapshot(
    query(collection(db, "kopeFeedRuns"), orderBy("at", "desc"), limit(8)),
    (snap) => onRuns(snap.docs.map((d) => d.data() as KopeFeedRun)),
    onError
  );
  return () => {
    unsubConfig();
    unsubRuns();
  };
}

export function setKopeFeedEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
  return callWithFreshToken("setKopeFeedEnabled", { enabled });
}

export function getMyAwbTracking(): Promise<{ awbs: FeedAwbRow[] }> {
  return callWithFreshToken("getMyAwbTracking", {});
}
