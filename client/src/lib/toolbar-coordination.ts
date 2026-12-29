import type { ToolbarPreferences } from "./toolbar-preferences";

export const toolbarLockName = "rete.toolbarPreferences.v1";
export type ToolbarLock = <T>(name: string, signal: AbortSignal | undefined, run: () => T) => Promise<T>;

export function browserToolbarLock(): ToolbarLock | null {
  try {
    const locks = globalThis.navigator?.locks;
    if (!locks?.request) return null;
    return (name, signal, run) => locks.request(name, { mode: "exclusive", signal }, run);
  } catch {
    return null;
  }
}

export function backupConsent(storage: Pick<Storage, "getItem" | "setItem"> | null,
  key: string, generation: string, rotate: () => string, refresh: () => void, manager?: ToolbarLock | null) {
  const lock = typeof window === "undefined" ? manager : browserToolbarLock();
  function write(value: boolean): boolean {
    if (!storage) return false;
    try {
      if (!value) {
        storage.setItem(key, "0");
        return storage.getItem(key) === "0";
      }
      const previous = storage.getItem(generation);
      const enabled = storage.getItem(key) === "1";
      if (enabled && previous && /^[0-9a-f]{32}$/.test(previous)) return true;
      const token = rotate();
      storage.setItem(generation, token);
      if (storage.getItem(generation) !== token) return false;
      if (!enabled) storage.setItem(key, "1");
      return storage.getItem(key) === "1" && storage.getItem(generation) === token;
    } catch {
      return false;
    } finally {
      refresh();
    }
  }
  return {
    // Preserve the synchronous API only for standalone, non-browser stores.
    setSync: (value: boolean) => lock === undefined && write(value),
    async setBackup(value: boolean, signal?: AbortSignal, available = () => true): Promise<boolean> {
      if (!storage || signal?.aborted) return false;
      try {
        if (!lock) return !value && write(false);
        // A queued opt-in must not undo a newer decision, including an off/on/off cycle.
        const prior = value && storage.getItem(key);
        const token = value && storage.getItem(generation);
        return await lock(toolbarLockName, signal, () => {
          if (signal?.aborted) return false;
          if (value && (!available() || storage.getItem(key) !== prior || storage.getItem(generation) !== token)) {
            refresh();
            return false;
          }
          return !signal?.aborted && write(value);
        });
      } catch {
        return false;
      }
    },
  };
}

type Review = {
  before: ToolbarPreferences;
  after?: ToolbarPreferences;
  signal: AbortSignal;
  begin: () => boolean;
  finish: (toolbar: ToolbarPreferences) => boolean;
};

type Outcome = "applied" | "stale" | "toolbarFailed" | "failed" | "unsupported";

export function coordinateToolbar(lock: ToolbarLock | null, store: {
  latest: () => ToolbarPreferences;
  matches: (saved: ToolbarPreferences) => boolean;
  write: (next: ToolbarPreferences, reviewed?: ToolbarPreferences) => ToolbarPreferences | null;
}) {
  return {
    async set(patch: Partial<ToolbarPreferences>, signal?: AbortSignal): Promise<boolean> {
      if (!lock || signal?.aborted) return false;
      const changes = { ...patch };
      const save = () => {
        if (signal?.aborted) return false;
        const latest = store.latest();
        return !signal?.aborted && store.matches(latest) && !!store.write({ ...latest, ...changes }, latest);
      };
      try {
        return await lock(toolbarLockName, signal, save);
      } catch {
        return false;
      }
    },

    async applyReviewed({ before, after, signal, begin, finish }: Review): Promise<Outcome> {
      // Keep validation, both writes and synchronous device changes in one lock grant.
      function commit(): Outcome {
        if (signal.aborted || !store.matches(before) || !begin() || signal.aborted) return "stale";
        const next = after ? store.write(after, before) : before;
        if (!next) return "toolbarFailed";
        if (signal.aborted || !store.matches(next) || !finish(next)) return "stale";
        return !signal.aborted && store.matches(next) ? "applied" : "stale";
      }
      try {
        if (!lock) return "unsupported";
        return await lock(toolbarLockName, signal, commit);
      } catch {
        return signal.aborted ? "stale" : "failed";
      }
    },
  };
}

type Slot<S> = { current: S | null };

export async function applyToolbarReview<S extends { toolbar: ToolbarPreferences; controller: AbortController }>(
  preferences: ReturnType<typeof coordinateToolbar>,
  saved: S, after: ToolbarPreferences | undefined, active: Slot<S>, pending: Slot<S>,
  current: (snapshot: S) => boolean,
  restore: (snapshot: S, valid: (snapshot: S) => boolean) => S | null,
): Promise<Outcome | undefined> {
  const { signal } = saved.controller;
  pending.current = saved;
  const valid = (snapshot: S) => pending.current === saved && !signal.aborted && current(snapshot);
  const result = await preferences.applyReviewed({
    before: saved.toolbar, after, signal,
    begin() {
      if (active.current !== saved || !valid(saved)) return false;
      active.current = null; // Ignore our own synchronous notifications until the new snapshot is ready.
      return true;
    },
    finish(toolbar) {
      const next = restore({ ...saved, toolbar }, valid);
      if (!next || !valid(next)) return false;
      active.current = next;
      return true;
    },
  });
  // Cleanup clears pending on unmount. Cancellation already owns the visible status.
  if (pending.current !== saved) return;
  const success = result === "applied" && active.current && valid(active.current);
  pending.current = null;
  if (signal.aborted) return;
  if (!success) active.current = null;
  return result === "applied" && !success ? "stale" : result;
}
