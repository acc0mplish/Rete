import { createSessionHistorySwitch, retainedHistory, type HistoryEntry } from "./session-history.ts";
import { HISTORY_GENERATION_KEY, renewHistoryGeneration } from "./local-tool-preferences.ts";

export const HISTORY_KEY = "rete.localSessionHistory.v1";

export function refreshHistoryOnStorage(
  event: Pick<StorageEvent, "key" | "newValue">,
  setRecording: (enabled: boolean) => void,
  refresh: () => void,
) {
  if (event.key !== null && event.key !== HISTORY_KEY && event.key !== HISTORY_GENERATION_KEY) return;
  if (event.key !== HISTORY_KEY || event.newValue === null) setRecording(false);
  refresh();
}

type HistoryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Snapshot = { enabled: boolean; entries: HistoryEntry[] };

export function createHistoryStorage(
  storage: () => HistoryStorage,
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

  function save(entries: readonly HistoryEntry[], generation?: string) {
    const retained = retainedHistory(entries, now());
    const raw = JSON.stringify(retained);
    const target = storage();
    if (generation !== undefined && target.getItem(HISTORY_GENERATION_KEY) !== generation) return;
    target.setItem(HISTORY_KEY, raw);
    onCommit?.({ enabled: true, entries: retained });
  }

  function clean(state: ReturnType<typeof read>) {
    if (state.enabled && JSON.stringify(state.entries) !== state.raw) save(state.entries);
  }

  function ensureGeneration() {
    const target = storage();
    const generation = target.getItem(HISTORY_GENERATION_KEY);
    if (generation === null) return renewHistoryGeneration(target);
    if (!/^[0-9a-f]{32}$/.test(generation)) throw new Error("Invalid history generation");
    return generation;
  }

  return {
    captureGeneration(onError?: () => void): string | null {
      try {
        return storage().getItem(HISTORY_KEY) === null ? null : ensureGeneration();
      } catch {
        onError?.();
        return null;
      }
    },
    load() {
      const state = read();
      clean(state);
      return { enabled: state.enabled, entries: state.entries };
    },
    refresh(previous: Snapshot, change?: () => void, options?: {
      validateGeneration: boolean;
      deferCleanup?: (generation: string | null) => void;
    }) {
      let current = previous;
      const outer = onCommit;
      onCommit = (state) => { current = state; };
      try {
        change?.();
        const state = read();
        current = state;
        const generation = state.enabled && options?.validateGeneration ? ensureGeneration() : null;
        if (options?.deferCleanup) {
          if (state.enabled && JSON.stringify(state.entries) !== state.raw) options.deferCleanup(generation);
        } else clean(state);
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
      } else if (!read().enabled) {
        renewHistoryGeneration(storage());
        save([]);
      }
    },
    append(entry: HistoryEntry, generation?: string) {
      const state = read();
      if (state.enabled) save([entry, ...state.entries], generation);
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

type RequestLock = (name: string, run: () => void) => Promise<void>;

export function createBrowserHistory(
  target: () => HistoryStorage,
  toolEnabled: () => boolean,
  setRecording: (enabled: boolean) => void,
  scheduleExpiry: Parameters<typeof createSessionHistorySwitch>[3],
  request?: RequestLock,
  now = Date.now,
) {
  const storage = createHistoryStorage(target, now);

  function lockRequest(): RequestLock | undefined {
    if (request) return request;
    try {
      const locks = navigator.locks;
      if (typeof locks?.request === "function") return (name, run) => locks.request(name, run);
    } catch {
      // Browser policy may deny access to the lock manager itself.
    }
    return undefined;
  }

  let epoch = 0;
  let revoking = false;
  let revokeFailed = false;
  let cleaning: number | undefined;
  let locked = false;

  function allowed() {
    if (revokeFailed || toolEnabled()) return true;
    epoch++;
    return false;
  }

  const history = createSessionHistorySwitch(
    allowed,
    (previous, change) => {
      if (revoking || revokeFailed) {
        return { enabled: false, entries: [], error: revokeFailed };
      }
      const state = storage.refresh(previous, change, {
        validateGeneration: true,
        // A queued no-op change runs refresh again, reading and pruning inside the lock.
        deferCleanup: locked ? undefined : scheduleCleanup,
      });
      return lockRequest() ? state : { ...state, error: true };
    },
    (enabled): void => setRecording(enabled && !revoking && !history.getSnapshot().error),
    scheduleExpiry, now,
  );

  function scheduleCleanup(generation: string | null) {
    if (cleaning === epoch || revoking) return;
    const scheduled = epoch;
    cleaning = scheduled;
    void edit(generation, () => {}).finally(() => {
      if (cleaning === scheduled) cleaning = undefined;
    });
  }

  async function revoke() {
    if (revoking) return;
    epoch++;
    revoking = true;
    setRecording(false);
    let entered = false;
    let lockFailed = false;
    const remove = () => {
      entered = true;
      try {
        storage.setEnabled(false);
        revokeFailed = false;
      } catch {
        revokeFailed = true;
      }
    };
    try {
      const acquire = lockRequest();
      if (!acquire) throw new Error("History lock unavailable");
      await acquire(HISTORY_KEY, remove);
    } catch {
      lockFailed = true;
      if (!entered) remove();
    }
    // Publish without reading history or running cleanup, even after OFF/ON.
    try {
      history.refresh();
      if (lockFailed) history.reportError();
    } finally {
      revoking = false;
    }
  }

  async function edit(generation: string | null, change: () => void) {
    if (revoking || revokeFailed) return;
    if (!toolEnabled()) return history.refresh();
    const scheduled = epoch;
    const commit = () => {
      if (scheduled !== epoch) return;
      if (!toolEnabled()) return history.refresh();
      // Even a no-op refresh can prune the new generation's history.
      try {
        if (target().getItem(HISTORY_GENERATION_KEY) !== generation) return;
      } catch {
        setRecording(false);
        history.reportError();
        return;
      }
      locked = true;
      try {
        history.refresh(change);
      } finally {
        locked = false;
      }
    };
    try {
      const acquire = lockRequest();
      if (!acquire) throw new Error("History lock unavailable");
      await acquire(HISTORY_KEY, commit);
    } catch {
      // Defer synchronous API failures until the initiating refresh has published.
      await Promise.resolve();
      if (scheduled !== epoch) return;
      if (!toolEnabled()) return history.refresh();
      history.reportError();
    }
  }

  // An OFF/ON in a peer can precede both preference events.
  function userEdit(change: () => void) {
    if (revoking || revokeFailed) return Promise.resolve();
    if (!toolEnabled()) {
      history.refresh();
      return Promise.resolve();
    }
    try {
      const generation = target().getItem(HISTORY_GENERATION_KEY);
      return edit(generation, change);
    } catch {
      history.reportError();
      return Promise.resolve();
    }
  }

  return {
    refresh: () => history.refresh(),
    getSnapshot: history.getSnapshot,
    subscribe: history.subscribe,
    captureGeneration: (): string | null => toolEnabled() && !revoking && !revokeFailed
      ? storage.captureGeneration(history.reportError) : null,
    append: (entry: HistoryEntry, generation: string) => edit(generation, () => storage.append(entry, generation)),
    remove: (entry: HistoryEntry) => userEdit(() => storage.remove(entry)),
    clear: () => userEdit(storage.clear),
    setEnabled: (enabled: boolean) => enabled
      ? userEdit(() => storage.setEnabled(true))
      : revoke(),
  };
}
