export type LocalTool = "ui.home" | "ui.keys" | "ui.palette";

const STORAGE_KEYS: Record<LocalTool, string> = {
  "ui.home": "rete.ui.home.v1",
  "ui.keys": "rete.ui.keys.v1",
  "ui.palette": "rete.ui.palette.v1",
};

type PreferencesStorage = Pick<Storage, "getItem" | "setItem">;

export function createLocalToolPreferences(storage: PreferencesStorage | null, observeAllOnSubscribe = true) {
  function read(tool: LocalTool): boolean {
    try {
      return storage?.getItem(STORAGE_KEYS[tool]) !== "0";
    } catch {
      return true;
    }
  }

  const current = new Map<LocalTool, boolean>();
  const listeners = new Set<() => void>();

  function get(tool: LocalTool): boolean {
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
    set(tool: LocalTool, value: boolean): boolean {
      if (!storage) return false;
      const previous = get(tool);
      try {
        storage.setItem(STORAGE_KEYS[tool], value ? "1" : "0");
      } catch {
        return false;
      }
      if (previous !== value) {
        current.set(tool, value);
        notify();
      }
      return true;
    },
    subscribe(listener: () => void): () => void {
      if (observeAllOnSubscribe) {
        get("ui.home");
        get("ui.keys");
        get("ui.palette");
      }
      const subscription = () => listener();
      listeners.add(subscription);
      return () => { listeners.delete(subscription); };
    },
    refresh(): void {
      let changed = false;
      for (const [tool, previous] of current) {
        const value = read(tool);
        if (value === previous) continue;
        current.set(tool, value);
        changed = true;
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
      preferences.refresh();
    }
  });
  return preferences;
}
