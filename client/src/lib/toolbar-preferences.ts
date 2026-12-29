import { browserToolbarLock, coordinateToolbar } from "./toolbar-coordination.ts";

export type ToolbarPreferences = Readonly<{
  autoHide: boolean;
  stats: boolean;
  encoder: boolean;
}>;

const STORAGE_KEY = "rete.toolbarPreferences.v1";
const GENERATION_KEY = "rete.toolbarPreferences.generation.v1";
const DEFAULTS: ToolbarPreferences = Object.freeze({ autoHide: true, stats: true, encoder: true });
type PreferencesStorage = Pick<Storage, "getItem" | "setItem">;

function decode(raw: string | null): ToolbarPreferences | null {
  if (raw === null) return DEFAULTS;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === "object" && parsed !== null && Object.keys(parsed).length === 3
    && Object.hasOwn(parsed, "autoHide") && "autoHide" in parsed && typeof parsed.autoHide === "boolean"
    && Object.hasOwn(parsed, "stats") && "stats" in parsed && typeof parsed.stats === "boolean"
    && Object.hasOwn(parsed, "encoder") && "encoder" in parsed && typeof parsed.encoder === "boolean") {
    return Object.freeze({ autoHide: parsed.autoHide, stats: parsed.stats, encoder: parsed.encoder });
  }
  return null;
}

export function createToolbarPreferences(storage: PreferencesStorage | null, lock = browserToolbarLock()) {
  function read() {
    if (!storage) return null;
    try {
      const generation = storage.getItem(GENERATION_KEY);
      if (generation !== null && !/^[0-9a-f]{32}$/.test(generation)) return null;
      const raw = storage.getItem(STORAGE_KEY);
      const value = decode(raw);
      if (!value || storage.getItem(GENERATION_KEY) !== generation) return null;
      return { generation, raw, value };
    } catch {
      return null;
    }
  }

  let persisted = read();
  let current = persisted?.value ?? DEFAULTS;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  function matches(saved: ToolbarPreferences): boolean {
    if (saved !== current || !persisted) return false;
    const live = read();
    if (live && live.raw === persisted.raw && live.generation === persisted.generation) return true;
    persisted = null;
    return false;
  }

  function refresh(event?: Pick<StorageEvent, "key">, preserveOnError = false): ToolbarPreferences {
    if (event && event.key !== null && event.key !== STORAGE_KEY && event.key !== GENERATION_KEY) return current;
    const live = read();
    if (!live && preserveOnError) return current;
    if (!event && live && persisted && live.raw === persisted.raw && live.generation === persisted.generation) return current;
    // Even a queued event for a reverted change ends the previous review.
    persisted = live;
    current = Object.freeze({ ...(live?.value ?? DEFAULTS) });
    notify();
    return current;
  }

  return {
    get: () => current,
    refresh,
    matches,
    subscribe(listener: () => void): () => void {
      const notify = () => listener();
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    ...coordinateToolbar(lock, {
      matches,
      latest: () => refresh(undefined, true),
      write({ autoHide, stats, encoder }, reviewed) {
        if (reviewed && !matches(reviewed)) return null;
        if (autoHide === current.autoHide && stats === current.stats && encoder === current.encoder) return current;
        if (!storage) return null;
        const next = Object.freeze({ autoHide, stats, encoder });
        const raw = JSON.stringify(next);
        try {
          // Keep the v1 payload unchanged. Rotate before writing so ABA is visible before events arrive.
          const generation = Array.from(crypto.getRandomValues(new Uint8Array(16)),
            byte => byte.toString(16).padStart(2, "0")).join("");
          storage.setItem(GENERATION_KEY, generation);
          if (reviewed && (current !== reviewed || storage.getItem(GENERATION_KEY) !== generation
            || storage.getItem(STORAGE_KEY) !== persisted?.raw)) return null;
          storage.setItem(STORAGE_KEY, raw);
          const confirmed = read();
          if (confirmed?.generation !== generation || confirmed.raw !== raw) {
            refresh(undefined, true);
            return null;
          }
          persisted = { generation, raw, value: next };
        } catch {
          // A rotated generation alone also invalidates reviews in this tab.
          refresh(undefined, true);
          return null;
        }
        current = next;
        notify();
        return next;
      },
    }),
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
    const preferences = createToolbarPreferences(storage);
    browserPreferences = preferences;
    if (typeof window !== "undefined") window.addEventListener("storage", (event) => {
      if (!event.storageArea || event.storageArea === storage) preferences.refresh(event);
    });
  }
  return browserPreferences;
}
