import { backupConsent, type ToolbarLock } from "./toolbar-coordination.ts";

export type LocalTool = "ui.home" | "ui.keys" | "ui.palette"
  | "ui.minimap" | "ui.power-state" | "ui.history" | "ui.workspace" | "ui.snippets" | "ui.backup";

const STORAGE_KEYS: Record<LocalTool, string> = {
  "ui.home": "rete.ui.home.v1",
  "ui.keys": "rete.ui.keys.v1",
  "ui.palette": "rete.ui.palette.v1",
  "ui.minimap": "rete.ui.minimap.v1",
  "ui.power-state": "rete.ui.power-state.v1",
  "ui.history": "rete.ui.history.v1",
  "ui.workspace": "rete.ui.workspace.v1",
  "ui.snippets": "rete.ui.snippets.v1",
  "ui.backup": "rete.ui.backup.v1",
};

function enabledByDefault(tool: LocalTool): boolean {
  return tool === "ui.home" || tool === "ui.keys" || tool === "ui.palette";
}

type PreferencesStorage = Pick<Storage, "getItem" | "setItem">;

export const HISTORY_GENERATION_KEY = "rete.ui.history.generation.v1";
const SNIPPET_GENERATION_KEY = "rete.ui.snippets.generation.v1";
const BACKUP_GENERATION_KEY = "rete.ui.backup.generation.v1";
type ApprovalTool = "ui.snippets" | "ui.backup";
const generationKey = (tool: ApprovalTool) => tool === "ui.backup" ? BACKUP_GENERATION_KEY : SNIPPET_GENERATION_KEY;

function newGeneration(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function renewHistoryGeneration(storage: PreferencesStorage): string {
  const generation = newGeneration();
  storage.setItem(HISTORY_GENERATION_KEY, generation);
  if (storage.getItem(HISTORY_GENERATION_KEY) !== generation) throw new Error("History generation unavailable");
  return generation;
}

export function createLocalToolPreferences(storage: PreferencesStorage | null, observeAllOnSubscribe = true,
  lock?: ToolbarLock | null) {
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
  let backupGeneration = 0;
  const tokens: Record<ApprovalTool, string | null> = { "ui.snippets": null, "ui.backup": null };

  // Only legacy opt-ins lack a token. Null means access is closed.
  function readToken(tool: ApprovalTool): string | null {
    try {
      if (!storage || storage.getItem(STORAGE_KEYS[tool]) !== "1") return null;
      const token = storage.getItem(generationKey(tool));
      if (token === null) return "";
      return /^[0-9a-f]{32}$/.test(token) ? token : null;
    } catch {
      return null;
    }
  }

  function update(tool: LocalTool, value?: boolean): boolean {
    if (tool === "ui.snippets" || tool === "ui.backup") {
      const token = value === false ? null : readToken(tool);
      value = token !== null;
      if (current.has(tool) && token === tokens[tool]) return false;
      if (tokens[tool] !== null) {
        if (tool === "ui.backup") backupGeneration++;
        else snippetGeneration++;
      }
      tokens[tool] = token;
    } else {
      value ??= read(tool);
      if (current.get(tool) === value) return false;
    }
    current.set(tool, value);
    return true;
  }

  function get(tool: LocalTool): boolean {
    if (!Object.hasOwn(STORAGE_KEYS, tool)) return false;
    if (tool === "ui.backup") {
      if (!current.has(tool)) update(tool);
      return readToken(tool) !== null;
    }
    const cached = current.get(tool);
    if (cached !== undefined) return cached;
    update(tool);
    return current.get(tool)!;
  }

  const notify = () => listeners.forEach(listener => listener());
  const consent = backupConsent(storage, STORAGE_KEYS["ui.backup"], BACKUP_GENERATION_KEY, newGeneration,
    () => { if (update("ui.backup")) notify(); }, lock);
  return {
    setBackup: consent.setBackup,
    get,
    backupApproval(): string | null {
      if (!current.has("ui.backup")) update("ui.backup");
      const token = readToken("ui.backup");
      return token === null || token !== tokens["ui.backup"] ? null : backupGeneration + "/" + token;
    },
    snippetPanelKey: () => get("ui.snippets") ? snippetGeneration : null,
    // Check consent without changing React snapshots or notifying subscribers.
    snippetAccessAllowed(generation: number): boolean {
      return generation === snippetGeneration && get("ui.snippets") && readToken("ui.snippets") === tokens["ui.snippets"];
    },
    historyAccessAllowed(): boolean {
      return get("ui.history") && read("ui.history");
    },
    set(tool: LocalTool, value: boolean): boolean {
      if (!storage || !Object.hasOwn(STORAGE_KEYS, tool)) return false;
      if (tool === "ui.backup") return consent.setSync(value);
      get(tool);
      try {
        if (tool === "ui.snippets" && value) {
          if (storage.getItem(STORAGE_KEYS[tool]) !== "1") {
            const token = newGeneration();
            storage.setItem(generationKey(tool), token);
            if (storage.getItem(generationKey(tool)) !== token) return false;
            storage.setItem(STORAGE_KEYS[tool], "1");
          }
        } else if (tool === "ui.history" && value) {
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
      return tool !== "ui.snippets" || current.get(tool) === value;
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
        for (const tool of ["ui.history", "ui.snippets", "ui.backup"] as const) {
          if (event.key !== null && event.key !== STORAGE_KEYS[tool]
            && !(tool === "ui.backup" && event.key === BACKUP_GENERATION_KEY)) continue;
          if (current.get(tool) && update(tool, false)) disabled = true;
        }
        if (disabled) notify();
      }
      let changed = false;
      for (const tool of current.keys()) {
        if (update(tool)) changed = true;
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

  const preferences = createLocalToolPreferences(storage, false);
  browserPreferences = preferences;
  window.addEventListener("storage", (event) => {
    if (event.storageArea && event.storageArea !== storage) return;
    if (event.key === null || event.key === SNIPPET_GENERATION_KEY || event.key === BACKUP_GENERATION_KEY || Object.values(STORAGE_KEYS).includes(event.key)) {
      preferences.refresh(event);
    }
  });
  return preferences;
}
