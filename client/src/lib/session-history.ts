import { readHistoryDeviceBinding, type HistoryDeviceBinding } from "./history-device.ts";

export const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const HISTORY_LIMIT = 100;

export type HistoryType = "desktop" | "viewOnly" | "application" | "extension" | "terminal";
export type HistoryStatus = "ended" | "interrupted";
export type HistoryPhase = "pending" | "active" | HistoryStatus;

export interface HistoryEntry {
  timestamp: number;
  type: HistoryType;
  durationSeconds: number;
  status: HistoryStatus;
  device?: HistoryDeviceBinding;
}

export function sameHistoryEntry(a: HistoryEntry, b: HistoryEntry): boolean {
  return a.timestamp === b.timestamp && a.type === b.type &&
    a.durationSeconds === b.durationSeconds && a.status === b.status &&
    a.device?.salt === b.device?.salt && a.device?.digest === b.device?.digest;
}

export function retainedHistory(entries: readonly unknown[], now: number): HistoryEntry[] {
  const result: HistoryEntry[] = [];
  for (const value of entries) {
    if (!value || typeof value !== "object") continue;
    const { timestamp, type, durationSeconds, status, device: binding } = value as Partial<HistoryEntry>;
    if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) ||
      timestamp <= now - HISTORY_RETENTION_MS || timestamp > now) continue;
    if (type !== "desktop" && type !== "viewOnly" && type !== "application" && type !== "extension" && type !== "terminal") continue;
    if (typeof durationSeconds !== "number" || !Number.isSafeInteger(durationSeconds) || durationSeconds < 0) continue;
    if (status !== "ended" && status !== "interrupted") continue;
    const device = type === "desktop" ? readHistoryDeviceBinding(binding) : undefined;
    result.push({ timestamp, type, durationSeconds, status, ...(device && { device }) });
  }
  return result.sort((a, b) => b.timestamp - a.timestamp).slice(0, HISTORY_LIMIT);
}

export function historyExpiryDelay(entries: readonly HistoryEntry[], now: number): number | undefined {
  const oldest = entries.at(-1);
  if (!oldest) return undefined;
  return Math.max(1, Math.min(oldest.timestamp + HISTORY_RETENTION_MS - now, 2 ** 31 - 1));
}

export function historyMatches(fields: readonly string[], query: string): boolean {
  const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const text = normalize(fields.join(" "));
  return normalize(query).split(/\s+/u).every((word) => text.includes(word));
}

type HistorySnapshot = { enabled: boolean; entries: HistoryEntry[]; error: boolean; deleteConflict?: boolean };
const hiddenHistory: HistorySnapshot = { enabled: false, entries: [], error: false };

export function createSessionHistorySwitch(
  toolEnabled: () => boolean,
  read: (previous: HistorySnapshot, change?: () => void) => HistorySnapshot,
  setRecording: (enabled: boolean) => void,
  scheduleExpiry: (refresh: () => void, delay: number) => () => void,
  now = Date.now,
) {
  const listeners = new Set<() => void>();
  let snapshot = hiddenHistory;
  let cancelExpiry: (() => void) | undefined;

  function refresh(change?: () => void) {
    cancelExpiry?.();
    cancelExpiry = undefined;
    const previous = snapshot;
    snapshot = toolEnabled() ? read(previous, change) : hiddenHistory;
    setRecording(snapshot.enabled);
    const delay = historyExpiryDelay(snapshot.entries, now());
    if (delay !== undefined) cancelExpiry = scheduleExpiry(refresh, delay);
    if (snapshot !== previous) listeners.forEach((listener) => listener());
  }

  return {
    refresh,
    reportError() {
      if (snapshot === hiddenHistory || snapshot.error) return;
      snapshot = { ...snapshot, error: true };
      listeners.forEach((listener) => listener());
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function observeSessionHistory<T>(
  source: { get: () => readonly T[]; subscribe: (sync: () => void) => () => unknown },
  inspect: (session: T) => { type: HistoryType; phase: HistoryPhase },
  watch: (session: T, update: () => void) => () => unknown,
  append: (entry: HistoryEntry, generation: string, device?: Promise<HistoryDeviceBinding | undefined>) => void,
  clock = { wall: () => Date.now(), elapsed: () => performance.now() },
  captureGeneration: () => string | null = () => "",
  bindDevice?: (session: T) => (() => Promise<HistoryDeviceBinding | undefined> | undefined) | undefined,
) {
  const observed = new Map<T, {
    update: () => void;
    stop: () => unknown;
  }>();
  let readConsent: ((generation: string) => string | null) | undefined;
  let recording = false;
  let stopSource: (() => unknown) | undefined;

  function sync(existing = false) {
    const sessions = new Set(recording ? source.get() : []);
    for (const [session, listener] of observed) {
      if (sessions.has(session)) continue;
      observed.delete(session);
      listener.stop();
      if (recording) listener.update();
    }

    for (const session of sessions) {
      if (!recording) break;
      if (observed.has(session)) continue;
      const type = inspect(session).type;
      let started: {
        elapsed: number;
        consent: string | null;
        canBind: boolean;
        device?: ReturnType<NonNullable<typeof bindDevice>>;
      } | undefined;
      const update = (removed = false, alreadyLive = false) => {
        if (!recording) return;
        const { phase } = inspect(session);
        if (phase === "active" && !removed) {
          if (!started) {
            const generation = captureGeneration();
            const consent = generation !== null && readConsent ? readConsent(generation) : generation;
            started = {
              consent,
              elapsed: clock.elapsed(),
              canBind: consent !== null && type === "desktop" && !alreadyLive,
            };
          }
          if (started.canBind && !started.device) started.device = bindDevice?.(session);
          return;
        }
        if ((!removed && phase === "pending") || started === undefined) return;
        const { elapsed, consent, device } = started;
        started = undefined;
        if (consent === null) return;
        // Freeze the write generation before any asynchronous device lookup.
        const generation = readConsent ? captureGeneration() : consent;
        if (generation === null || (readConsent && readConsent(generation) !== consent)) return;
        const durationSeconds = Math.max(0, Math.floor((clock.elapsed() - elapsed) / 1000));
        append({ timestamp: clock.wall(), type, durationSeconds, status: phase === "interrupted" ? phase : "ended" },
          generation, device?.());
      };
      const onRemoved = () => update(true);
      observed.set(session, {
        update: onRemoved,
        stop: watch(session, () => { if (observed.get(session)?.update === onRemoved) update(); }),
      });
      update(false, existing);
    }
  }

  function setRecording(enabled: boolean) {
    if (recording === enabled) return;
    recording = enabled;
    if (enabled) stopSource = source.subscribe(() => sync());
    else {
      stopSource?.();
      stopSource = undefined;
    }
    sync(enabled);
  }

  return Object.assign(setRecording, {
    trackConsent(read: (generation: string) => string | null) {
      readConsent = read;
    },
  });
}
