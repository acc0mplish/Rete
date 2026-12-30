// Non-secret, opt-in UI memory for the last explicit connection mode and quality preset.
import type { PresetId } from "./presets";

export const CONNECTION_CHOICE_KEY = "rete.ui.connection.v1";

export const CONNECTION_MODES = ["desktop", "viewOnly", "extension", "application", "terminal"] as const;
export const CONNECTION_PRESETS = ["saver", "balanced", "smooth", "hd", "native"] as const satisfies readonly PresetId[];

export type ConnectionMode = (typeof CONNECTION_MODES)[number];
export type ConnectionPreset = (typeof CONNECTION_PRESETS)[number];

export interface ConnectionChoice {
  mode?: ConnectionMode;
  preset?: ConnectionPreset;
}

export function isConnectionMode(value: unknown): value is ConnectionMode {
  return typeof value === "string" && (CONNECTION_MODES as readonly string[]).includes(value);
}

export function isConnectionPreset(value: unknown): value is ConnectionPreset {
  return typeof value === "string" && (CONNECTION_PRESETS as readonly string[]).includes(value);
}

/** Parse stored JSON without touching storage. Unsupported or missing fields are dropped. */
export function parseConnectionChoice(raw: string | null | undefined): ConnectionChoice | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const mode = isConnectionMode(record.mode) ? record.mode : undefined;
  const preset = isConnectionPreset(record.preset) ? record.preset : undefined;
  if (!mode && !preset) return null;
  return { ...(mode ? { mode } : {}), ...(preset ? { preset } : {}) };
}

/** Serialize only supported, non-secret fields. */
export function formatConnectionChoice(choice: ConnectionChoice): string | null {
  const mode = isConnectionMode(choice.mode) ? choice.mode : undefined;
  const preset = isConnectionPreset(choice.preset) ? choice.preset : undefined;
  if (!mode && !preset) return null;
  return JSON.stringify({ ...(mode ? { mode } : {}), ...(preset ? { preset } : {}) });
}

export function loadConnectionChoice(): ConnectionChoice | null {
  try {
    const storage = globalThis.localStorage;
    return storage ? parseConnectionChoice(storage.getItem(CONNECTION_CHOICE_KEY)) : null;
  } catch {
    return null;
  }
}

export function saveConnectionChoice(choice: ConnectionChoice): boolean {
  const raw = formatConnectionChoice(choice);
  if (!raw) return false;
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    storage.setItem(CONNECTION_CHOICE_KEY, raw);
    return true;
  } catch {
    return false;
  }
}
