import { retainedHistory, type HistoryEntry } from "./session-history.ts";

export const HISTORY_KEY = "rete.localSessionHistory.v1";

type Snapshot = { enabled: boolean; entries: HistoryEntry[] };

export function createHistoryStorage(
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">,
  now = Date.now,
) {
  // A void change callback can commit before the refresh read fails.
  let onCommit: ((state: Snapshot) => void) | undefined;

  function disabled(): Snapshot {
    const state = { enabled: false, entries: [] };
    onCommit?.(state);
    return state;
  }

  function read(): Snapshot & { raw?: string } {
    const raw = storage().getItem(HISTORY_KEY);
    if (raw === null) return disabled();
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error("Invalid local session history");
    const entries = retainedHistory(data, now());
    return { enabled: true, entries, raw };
  }

  function save(entries: readonly HistoryEntry[]) {
    const retained = retainedHistory(entries, now());
    storage().setItem(HISTORY_KEY, JSON.stringify(retained));
    onCommit?.({ enabled: true, entries: retained });
  }

  function clean(state: ReturnType<typeof read>) {
    if (state.enabled && JSON.stringify(state.entries) !== state.raw) save(state.entries);
  }

  return {
    load() {
      const state = read();
      clean(state);
      return { enabled: state.enabled, entries: state.entries };
    },
    refresh(previous: Snapshot, change?: () => void) {
      let current = previous;
      const outer = onCommit;
      onCommit = (state) => { current = state; };
      try {
        change?.();
        const state = read();
        current = state;
        clean(state);
        return { enabled: state.enabled, entries: state.entries, error: false };
      } catch {
        const entries = current.enabled ? retainedHistory(current.entries, now()) : [];
        return { enabled: current.enabled, entries, error: true };
      } finally {
        onCommit = outer;
      }
    },
    setEnabled(enabled: boolean) {
      if (!enabled) {
        storage().removeItem(HISTORY_KEY);
        disabled();
      } else if (!read().enabled) save([]);
    },
    append(entry: HistoryEntry) {
      const state = read();
      if (state.enabled) save([entry, ...state.entries]);
    },
    remove(entry: HistoryEntry) {
      const state = read();
      if (!state.enabled) return;
      const index = state.entries.findIndex((row) => row.timestamp === entry.timestamp &&
        row.type === entry.type && row.durationSeconds === entry.durationSeconds && row.status === entry.status);
      if (index >= 0) state.entries.splice(index, 1);
      save(state.entries);
    },
    clear() {
      if (storage().getItem(HISTORY_KEY) === null) disabled();
      else save([]);
    },
  };
}
