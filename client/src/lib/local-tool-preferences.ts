export type LocalTool = "ui.home" | "ui.keys" | "ui.palette"
  | "ui.minimap" | "ui.power-state" | "ui.history" | "ui.workspace" | "ui.snippets";

const STORAGE_KEYS: Record<LocalTool, string> = {
  "ui.home": "rete.ui.home.v1",
  "ui.keys": "rete.ui.keys.v1",
  "ui.palette": "rete.ui.palette.v1",
  "ui.minimap": "rete.ui.minimap.v1",
  "ui.power-state": "rete.ui.power-state.v1",
  "ui.history": "rete.ui.history.v1",
  "ui.workspace": "rete.ui.workspace.v1",
  "ui.snippets": "rete.ui.snippets.v1",
};

function enabledByDefault(tool: LocalTool): boolean {
  return tool === "ui.home" || tool === "ui.keys" || tool === "ui.palette";
}

type PreferencesStorage = Pick<Storage, "getItem" | "setItem">;

export const HISTORY_GENERATION_KEY = "rete.ui.history.generation.v1";

export function renewHistoryGeneration(storage: PreferencesStorage): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const generation = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  storage.setItem(HISTORY_GENERATION_KEY, generation);
  if (storage.getItem(HISTORY_GENERATION_KEY) !== generation) throw new Error("History generation unavailable");
  return generation;
}

export function createLocalToolPreferences(storage: PreferencesStorage | null, observeAllOnSubscribe = true) {
  function read(tool: LocalTool): boolean {
    const fallback = enabledByDefault(tool);
    try {
      const value = storage?.getItem(STORAGE_KEYS[tool]);
      return fallback ? value !== "0" : value === "1";
    } catch {
      return fallback;
    }
  }

  const current = new Map<LocalTool, boolean>();
  const listeners = new Set<() => void>();
  let snippetGeneration = 0;

  function update(tool: LocalTool, value: boolean): boolean {
    if (current.get(tool) === value) return false;
    if (tool === "ui.snippets" && !value) snippetGeneration++;
    current.set(tool, value);
    return true;
  }

  function get(tool: LocalTool): boolean {
    if (!Object.hasOwn(STORAGE_KEYS, tool)) return false;
    const cached = current.get(tool);
    if (cached !== undefined) return cached;
    const value = read(tool);
    current.set(tool, value);
    return value;
  }

  function notify(): void {
    listeners.forEach((listener) => listener());
  }

  return {
    get,
    snippetPanelKey: () => get("ui.snippets") ? snippetGeneration : null,
    // Check consent without changing React snapshots or notifying subscribers.
    historyAccessAllowed(): boolean {
      return get("ui.history") && read("ui.history");
    },
    set(tool: LocalTool, value: boolean): boolean {
      if (!storage || !Object.hasOwn(STORAGE_KEYS, tool)) return false;
      get(tool);
      try {
        if (tool === "ui.history" && value) {
          // The cached switch can still be ON after another tab disabled it.
          if (storage.getItem(STORAGE_KEYS[tool]) !== "1") {
            renewHistoryGeneration(storage);
            storage.setItem(STORAGE_KEYS[tool], "1");
          }
        } else {
          storage.setItem(STORAGE_KEYS[tool], value ? "1" : "0");
        }
      } catch {
        return false;
      }
      if (update(tool, value)) notify();
      return true;
    },
    subscribe(listener: () => void): () => void {
      if (observeAllOnSubscribe) {
        for (const tool of Object.keys(STORAGE_KEYS) as LocalTool[]) get(tool);
      }
      const subscription = () => listener();
      listeners.add(subscription);
      return () => { listeners.delete(subscription); };
    },
    refresh(event?: Pick<StorageEvent, "key" | "newValue">): void {
      // A queued disable can arrive after storage already says enabled again.
      // Publish the boundary synchronously. Only a fresh read can enable a tool.
      if (event && event.newValue !== undefined && event.newValue !== "1") {
        let disabled = false;
        for (const tool of ["ui.history", "ui.snippets"] as const) {
          if (event.key !== null && event.key !== STORAGE_KEYS[tool]) continue;
          if (current.get(tool) && update(tool, false)) disabled = true;
        }
        if (disabled) notify();
      }
      let changed = false;
      for (const tool of current.keys()) {
        if (update(tool, read(tool))) changed = true;
      }
      if (changed) notify();
    },
  };
}

const serverPreferences = createLocalToolPreferences(null, false);
let browserPreferences: ReturnType<typeof createLocalToolPreferences> | undefined;

export function localToolPreferences() {
  if (typeof window === "undefined") return serverPreferences;
  if (browserPreferences) return browserPreferences;

  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // Access to localStorage can be denied by the browser.
  }

  // UI subscribers observe snapshots for supported tools only.
  const preferences = createLocalToolPreferences(storage, false);
  browserPreferences = preferences;
  window.addEventListener("storage", (event) => {
    if (event.storageArea && event.storageArea !== storage) return;
    if (event.key === null || Object.values(STORAGE_KEYS).includes(event.key)) {
      preferences.refresh(event);
    }
  });
  return preferences;
}
