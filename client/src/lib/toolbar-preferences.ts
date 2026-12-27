export type ToolbarPreferences = Readonly<{
  autoHide: boolean;
  stats: boolean;
  encoder: boolean;
}>;

const STORAGE_KEY = "rete.toolbarPreferences.v1";
const DEFAULTS: ToolbarPreferences = Object.freeze({ autoHide: true, stats: true, encoder: true });
type PreferencesStorage = Pick<Storage, "getItem" | "setItem">;

export function createToolbarPreferences(storage: PreferencesStorage | null) {
  let current = DEFAULTS;
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    if (saved != null) {
      const parsed: unknown = JSON.parse(saved);
      if (typeof parsed === "object" && parsed !== null && Object.keys(parsed).length === 3
        && Object.hasOwn(parsed, "autoHide") && "autoHide" in parsed && typeof parsed.autoHide === "boolean"
        && Object.hasOwn(parsed, "stats") && "stats" in parsed && typeof parsed.stats === "boolean"
        && Object.hasOwn(parsed, "encoder") && "encoder" in parsed && typeof parsed.encoder === "boolean") {
        current = Object.freeze({ autoHide: parsed.autoHide, stats: parsed.stats, encoder: parsed.encoder });
      }
    }
  } catch {
    // Invalid JSON or unavailable storage leaves the defaults in place.
  }

  const listeners = new Set<() => void>();
  return {
    get: () => current,
    subscribe(listener: () => void): () => void {
      const notify = () => listener();
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    set({ autoHide, stats, encoder }: ToolbarPreferences): boolean {
      if (autoHide === current.autoHide && stats === current.stats && encoder === current.encoder) return true;
      if (!storage) return false;
      const next = Object.freeze({ autoHide, stats, encoder });
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        return false;
      }
      current = next;
      listeners.forEach((notify) => notify());
      return true;
    },
  };
}

let browserPreferences: ReturnType<typeof createToolbarPreferences> | undefined;

export function toolbarPreferences() {
  if (!browserPreferences) {
    let storage: PreferencesStorage | null = null;
    try {
      storage = globalThis.localStorage ?? null;
    } catch {
      // Accessing localStorage itself can be denied by the browser.
    }
    browserPreferences = createToolbarPreferences(storage);
  }
  return browserPreferences;
}
