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
}

export function retainedHistory(entries: readonly unknown[], now: number): HistoryEntry[] {
  const result: HistoryEntry[] = [];
  for (const value of entries) {
    if (!value || typeof value !== "object") continue;
    const { timestamp, type, durationSeconds, status } = value as Partial<HistoryEntry>;
    if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) ||
      timestamp <= now - HISTORY_RETENTION_MS || timestamp > now) continue;
    if (type !== "desktop" && type !== "viewOnly" && type !== "application" && type !== "extension" && type !== "terminal") continue;
    if (typeof durationSeconds !== "number" || !Number.isSafeInteger(durationSeconds) || durationSeconds < 0) continue;
    if (status !== "ended" && status !== "interrupted") continue;
    result.push({ timestamp, type, durationSeconds, status });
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

export function observeSessionHistory<T>(
  source: { get: () => readonly T[]; subscribe: (sync: () => void) => () => unknown },
  inspect: (session: T) => { type: HistoryType; phase: HistoryPhase },
  watch: (session: T, update: () => void) => () => unknown,
  append: (entry: HistoryEntry) => void,
  clock = { wall: () => Date.now(), elapsed: () => performance.now() },
) {
  const observed = new Map<T, { update: () => void; stop: () => unknown }>();
  let recording = false;

  function sync() {
    const sessions = new Set(recording ? source.get() : []);
    for (const [session, listener] of observed) {
      if (sessions.has(session)) continue;
      if (recording) listener.update();
      listener.stop();
      observed.delete(session);
    }

    for (const session of sessions) {
      if (observed.has(session)) continue;
      const type = inspect(session).type;
      let started: number | undefined;
      const update = (removed = false) => {
        const { phase } = inspect(session);
        if (phase === "active" && !removed) {
          started ??= clock.elapsed();
          return;
        }
        if ((!removed && phase === "pending") || started === undefined) return;
        const durationSeconds = Math.max(0, Math.floor((clock.elapsed() - started) / 1000));
        started = undefined;
        append({ timestamp: clock.wall(), type, durationSeconds, status: phase === "interrupted" ? phase : "ended" });
      };
      observed.set(session, { update: () => update(true), stop: watch(session, () => update()) });
      update();
    }
  }

  source.subscribe(sync);
  return (enabled: boolean) => {
    if (recording === enabled) return;
    recording = enabled;
    sync();
  };
}
