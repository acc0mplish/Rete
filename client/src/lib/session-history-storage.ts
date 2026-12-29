import { createSessionHistorySwitch, retainedHistory, sameHistoryEntry, type HistoryEntry } from "./session-history.ts";
import { HISTORY_GENERATION_KEY, renewHistoryGeneration } from "./local-tool-preferences.ts";

export const HISTORY_KEY = "rete.localSessionHistory.v1";
const DELETION_KEY = HISTORY_GENERATION_KEY + ".deletion";

export function refreshHistoryOnStorage(
  event: Pick<StorageEvent, "key" | "newValue">,
  setRecording: (enabled: boolean) => void,
  refresh: (() => void) & { checksConsent?: boolean },
) {
  if (event.key !== null && event.key !== HISTORY_KEY && event.key !== HISTORY_GENERATION_KEY) return;
  if (event.key === null || event.newValue === null ||
      (event.key === HISTORY_GENERATION_KEY && !refresh.checksConsent)) setRecording(false);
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

  function read(at?: number): Snapshot & { raw?: string } {
    const raw = storage().getItem(HISTORY_KEY);
    if (raw === null) return disabled();
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error("Invalid local session history");
    const entries = retainedHistory(data, at ?? now());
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

  function ensureGeneration(generation = storage().getItem(HISTORY_GENERATION_KEY)) {
    if (generation === null) return renewHistoryGeneration(storage());
    if (!/^[0-9a-f]{32}$/.test(generation)) throw new Error("Invalid history generation");
    return generation;
  }

  // Only a matching row deletion carries consent forward. Clear and renewed
  // consent start a new interval even if several storage events are pending.
  function consent(generation: string) {
    const marker = storage().getItem(DELETION_KEY);
    if (!marker) return generation;
    let data: unknown;
    try { data = JSON.parse(marker); } catch { return generation; }
    if (!Array.isArray(data) || data.length !== 4) return generation;
    const [previous, next, root, single] = data;
    // A reader can still see the previous generation during publication.
    if (previous !== generation && !(single === true && next === generation)) return generation;
    return typeof root === "string" && /^[0-9a-f]{32}$/.test(root) ? root : generation;
  }

  function rotateForDeletion(single = false) {
    const target = storage();
    const previous = target.getItem(HISTORY_GENERATION_KEY);
    const root = previous && consent(previous);
    renewHistoryGeneration({
      getItem: key => target.getItem(key),
      setItem(key, next) {
        target.setItem(DELETION_KEY, JSON.stringify([previous, next, root, single]));
        if (target.getItem(key) !== previous) throw new Error("History generation changed");
        target.setItem(key, next);
      },
    });
  }

  return {
    consent,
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
    contains(entry: HistoryEntry) {
      return read().entries.some((row) => sameHistoryEntry(row, entry));
    },
    matches(entries: HistoryEntry[]) {
      const at = now();
      const { enabled, entries: current } = read(at);
      const expected = retainedHistory(entries, at);
      return enabled && current.length === expected.length && current.every((row, i) => sameHistoryEntry(row, expected[i]));
    },
    refresh(previous: Snapshot, change?: () => void, options?: {
      validateGeneration: boolean;
      readOnly?: boolean;
      onGeneration?: (entries: HistoryEntry[], generation: string) => void;
      deferCleanup?: (generation: string | null) => void;
    }) {
      let current = previous;
      const outer = onCommit;
      onCommit = (state) => { current = state; };
      try {
        change?.();
        const before = options?.validateGeneration ? storage().getItem(HISTORY_GENERATION_KEY) : null;
        const state = read();
        current = state;
        let generation: string | null = null;
        if (state.enabled && options?.validateGeneration) {
          if (storage().getItem(HISTORY_GENERATION_KEY) !== before) throw new Error("History generation changed");
          if (options.readOnly && before === null) return { enabled: false, entries: [], error: false };
          generation = ensureGeneration(before);
          options.onGeneration?.(state.entries, generation);
        }
        if (options?.readOnly) return { enabled: state.enabled, entries: state.entries, error: false };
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
    remove(entry: HistoryEntry, invalidate = false) {
      const state = read();
      if (!state.enabled) return;
      const index = state.entries.findIndex((row) => sameHistoryEntry(row, entry));
      if (index < 0) return;
      if (invalidate) rotateForDeletion(true);
      state.entries.splice(index, 1);
      save(state.entries);
    },
    clear(invalidate = false) {
      if (storage().getItem(HISTORY_KEY) === null) disabled();
      else {
        if (invalidate) rotateForDeletion();
        save([]);
      }
    },
  };
}

type RequestLock = (name: string, run: () => void) => Promise<void>;

export function createBrowserHistory(
  target: () => HistoryStorage,
  toolEnabled: () => boolean,
  setRecording: ((enabled: boolean) => void) & { trackConsent?: (read: (generation: string) => string | null) => void },
  scheduleExpiry: Parameters<typeof createSessionHistorySwitch>[3],
  request?: RequestLock,
  now = Date.now,
) {
  const storage = createHistoryStorage(target, now);
  let activeConsent: string | undefined;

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
  let deleting = 0;
  const rendered = new WeakMap<HistoryEntry | HistoryEntry[], { generation: string; epoch: number }>();

  function allowed() {
    if (revokeFailed || toolEnabled()) return true;
    epoch++;
    return false;
  }

  let failedDeletion: string | undefined;
  const deletionConflict = () => {};
  const history = createSessionHistorySwitch(
    allowed,
    (previous, change) => {
      if (revoking || revokeFailed) {
        return { enabled: false, entries: [], error: revokeFailed };
      }
      const state = storage.refresh(previous, change, {
        validateGeneration: true,
        readOnly: change === deletionConflict,
        onGeneration: (entries, generation) => {
          const consent = storage.consent(generation);
          if (activeConsent !== undefined && activeConsent !== consent) setRecording(false);
          activeConsent = consent;
          if (change === deletionConflict) failedDeletion = generation;
          else if (generation !== failedDeletion) failedDeletion = undefined;
          const binding = { generation, epoch };
          rendered.set(entries, binding);
          for (const entry of entries) rendered.set(entry, binding);
        },
        // A queued no-op change runs refresh again, reading and pruning inside the lock.
        deferCleanup: locked ? undefined : scheduleCleanup,
      });
      if (!state.enabled) failedDeletion = undefined;
      if (!lockRequest()) return { ...state, error: true };
      return (change === deletionConflict || failedDeletion !== undefined) && !state.error
        ? { ...state, deleteConflict: true } : state;
    },
    (enabled): void => {
      setRecording(enabled && !revoking && !history.getSnapshot().error);
    },
    scheduleExpiry, now,
  );

  setRecording.trackConsent?.(generation => {
    try {
      return storage.consent(generation);
    } catch {
      history.reportError();
      return null;
    }
  });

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

  async function edit(generation: string | null, change: () => void, deletion?: HistoryEntry | HistoryEntry[]) {
    if (revoking || revokeFailed) return;
    if (!toolEnabled()) return history.refresh();
    const scheduled = epoch;
    const commit = () => {
      if (revoking || revokeFailed || (scheduled !== epoch && !deletion)) return;
      if (!toolEnabled()) return history.refresh();
      // Even a no-op refresh can prune the new generation's history.
      try {
        if (target().getItem(HISTORY_GENERATION_KEY) !== generation ||
            (deletion && (scheduled !== epoch || !generation ||
              (Array.isArray(deletion) ? !storage.matches(deletion) : target().getItem(HISTORY_KEY) === null)))) {
          if (deletion) history.refresh(deletionConflict);
          return;
        }
      } catch {
        setRecording(false);
        history.reportError();
        return;
      }
      locked = true;
      try {
        if (deletion) failedDeletion = undefined;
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
  function enable() {
    if (revoking || revokeFailed) return Promise.resolve();
    if (!toolEnabled()) {
      history.refresh();
      return Promise.resolve();
    }
    try {
      const generation = target().getItem(HISTORY_GENERATION_KEY);
      return edit(generation, () => storage.setEnabled(true));
    } catch {
      history.reportError();
      return Promise.resolve();
    }
  }

  async function deleteEntries(source: HistoryEntry | HistoryEntry[], change: () => void) {
    const binding = rendered.get(source);
    deleting++;
    try {
      await edit(binding?.epoch === epoch ? binding.generation : null, change, source);
    } finally {
      deleting--;
    }
  }

  async function useEntry(entry: HistoryEntry, act: () => void) {
    const generation = rendered.get(entry)?.generation;
    const scheduled = epoch;
    if (!entry.device || !generation || deleting || revoking || revokeFailed || !toolEnabled()) return;
    try {
      await lockRequest()?.(HISTORY_KEY, () => {
        const snapshot = history.getSnapshot();
        if (scheduled !== epoch || deleting || revoking || revokeFailed || !toolEnabled() ||
            !snapshot.enabled || snapshot.error || !storage.contains(entry) ||
            target().getItem(HISTORY_GENERATION_KEY) !== generation || !toolEnabled()) return;
        act();
      });
    } catch {
      history.reportError();
    }
  }

  return {
    refresh: Object.assign(() => history.refresh(), { checksConsent: true }),
    getSnapshot: history.getSnapshot,
    subscribe: history.subscribe,
    captureGeneration: (): string | null => toolEnabled() && !revoking && !revokeFailed
      ? storage.captureGeneration(history.reportError) : null,
    append: (entry: HistoryEntry, generation: string) => edit(generation, () => storage.append(entry, generation)),
    remove: (entry: HistoryEntry) => deleteEntries(entry, () => storage.remove(entry, true)),
    clear: (...source: [] | [HistoryEntry[]]) =>
      deleteEntries(source.length ? source[0] : history.getSnapshot().entries, () => storage.clear(true)),
    useEntry,
    setEnabled: (enabled: boolean) => enabled ? enable() : revoke(),
  };
}
