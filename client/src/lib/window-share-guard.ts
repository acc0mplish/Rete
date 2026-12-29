export type WindowIdentity = Readonly<{ applicationId: string; windowId: string; generation: number }>;
export type SyntheticWindow = WindowIdentity & Readonly<{ title: string }>;

export const SHARE_STOP_REASONS = ["locked", "closed", "replaced", "permissionRevoked"] as const;
export type ShareStopReason = (typeof SHARE_STOP_REASONS)[number];

export type SelectionFailure =
  "unsupportedOs" | "invalid" | "notFound" | "identityMismatch" | "ambiguous" | "busy" | "permissionRevoked";
export type WindowMatchFailure = Exclude<SelectionFailure, "unsupportedOs" | "busy" | "permissionRevoked">;
export type WindowSupport =
  | Readonly<{ supported: true; reason: null }>
  | Readonly<{ supported: false; reason: "unsupportedOs" }>;
export type WindowMatch =
  | Readonly<{ ok: true; window: SyntheticWindow }>
  | Readonly<{ ok: false; reason: WindowMatchFailure }>;

/** Counts and reason only: no window title, identifier, input, or frame content. */
export type AuditSummary = Readonly<{
  event: "shareStopped"; reason: ShareStopReason; discardedInputs: number;
  discardedFrames: number; autoFullscreen: false;
}>;
export type ShareState = Readonly<{
  phase: "idle" | "sharing" | "stopped"; target: SyntheticWindow | null; epoch: number;
  inputs: readonly string[]; frames: readonly string[]; fullscreen: false;
  retired: Readonly<Record<string, number>>;
  stopReason: ShareStopReason | null; audit: AuditSummary | null;
}>;
export type SelectionResult = Readonly<{
  state: ShareState; failure: SelectionFailure | null; window: SyntheticWindow | null;
}>;

const EMPTY_ITEMS: readonly string[] = Object.freeze([]);
const CONTROL = /[\u0000-\u001f\u007f]/;
const SUPPORTED: WindowSupport = Object.freeze({ supported: true, reason: null });
const UNSUPPORTED: WindowSupport = Object.freeze({ supported: false, reason: "unsupportedOs" });

export const IDLE_SHARE: ShareState = Object.freeze({
  phase: "idle", target: null, epoch: 0, inputs: EMPTY_ITEMS, frames: EMPTY_ITEMS,
  fullscreen: false, stopReason: null, audit: null, retired: Object.freeze({}),
});

function immutable(state: ShareState): ShareState {
  return Object.freeze(state);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128
    && value.trim() === value && !CONTROL.test(value);
}

function validTitle(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && !CONTROL.test(value);
}

function validGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validIdentity(value: unknown): value is WindowIdentity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const source = value as Record<string, unknown>;
  return validId(source.applicationId) && validId(source.windowId)
    && validGeneration(source.generation);
}

export function readSyntheticWindow(value: unknown): SyntheticWindow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const { applicationId, windowId, generation, title } = source;
  if (!validId(applicationId) || !validId(windowId) || !validTitle(title)
    || !validGeneration(generation)) return null;
  return Object.freeze({ applicationId, windowId, generation, title });
}

export function supportForPlatform(platform: unknown): WindowSupport {
  if (typeof platform !== "string") return UNSUPPORTED;
  const normalized = platform.trim().toLowerCase();
  return normalized === "windows" || normalized === "win32" ? SUPPORTED : UNSUPPORTED;
}

function matchFailure(reason: WindowMatchFailure): WindowMatch {
  const match: WindowMatch = { ok: false, reason };
  return Object.freeze(match);
}

function matched(window: SyntheticWindow): WindowMatch {
  const match: WindowMatch = { ok: true, window };
  return Object.freeze(match);
}

function selectionResult(
  state: ShareState, failure: SelectionFailure | null, window: SyntheticWindow | null,
): SelectionResult {
  const result: SelectionResult = { state, failure, window };
  return Object.freeze(result);
}

/** Titles are never part of identity; all three identity fields must match exactly. */
export function matchWindow(
  catalog: readonly SyntheticWindow[], target: unknown,
): WindowMatch {
  if (!validIdentity(target)) return matchFailure("invalid");
  const rawTitle = (target as WindowIdentity & { title?: unknown }).title;
  const title = typeof rawTitle === "string" ? rawTitle : null;
  let match: SyntheticWindow | null = null;
  let matches = 0;
  let titleMatches = 0;
  for (const entry of catalog) {
    const window = readSyntheticWindow(entry);
    if (!window) continue;
    if (title !== null && window.title === title) titleMatches++;
    if (window.applicationId === target.applicationId
      && window.windowId === target.windowId
      && window.generation === target.generation) {
      match = window;
      matches++;
    }
  }
  if (matches > 1) return matchFailure("ambiguous");
  if (match) return matched(match);
  const reason = title !== null && titleMatches > 0 ? "identityMismatch" : "notFound";
  return matchFailure(reason);
}

function windowKey(window: WindowIdentity): string {
  return JSON.stringify([window.applicationId, window.windowId]);
}

export function isRetired(state: ShareState, window: WindowIdentity): boolean {
  return window.generation <= (state.retired[windowKey(window)] ?? 0);
}

export function selectWindow(
  state: ShareState, catalog: readonly SyntheticWindow[], platform: unknown, target: unknown,
): SelectionResult {
  if (!supportForPlatform(platform).supported) return selectionResult(state, "unsupportedOs", null);
  if (state.stopReason === "permissionRevoked") return selectionResult(state, "permissionRevoked", null);
  if (state.phase === "sharing") return selectionResult(state, "busy", null);
  const match = matchWindow(catalog, target);
  if (!match.ok) {
    // A failed replacement cancels pending consent without retiring the old window.
    const next = match.reason === "ambiguous" && state.target
      ? stopShare({ ...state, target: null }, "replaced") : state;
    return selectionResult(next, match.reason, null);
  }
  if (isRetired(state, match.window)) return selectionResult(state, "identityMismatch", null);
  const next = immutable({ ...state, phase: "idle", target: match.window, stopReason: null });
  return selectionResult(next, null, match.window);
}

export function startShare(state: ShareState, platform: unknown): ShareState {
  if (state.phase !== "idle" || state.target === null
    || !supportForPlatform(platform).supported) return state;
  return immutable({
    ...state, phase: "sharing", epoch: state.epoch + 1, inputs: EMPTY_ITEMS, frames: EMPTY_ITEMS,
  });
}

function queued(state: ShareState, key: "inputs" | "frames", value: unknown): ShareState {
  if (state.phase !== "sharing" || typeof value !== "string"
    || value.length === 0 || value.length > 4096) return state;
  const items = Object.freeze([...state[key], value]);
  if (key === "inputs") return immutable({ ...state, inputs: items });
  return immutable({ ...state, frames: items });
}

export function queueInput(state: ShareState, epoch: number, value: unknown): ShareState {
  return epoch === state.epoch ? queued(state, "inputs", value) : state;
}

export function queueFrame(state: ShareState, epoch: number, value: unknown): ShareState {
  return epoch === state.epoch ? queued(state, "frames", value) : state;
}

/** Stop immediately, drop queued input and frames, and stay in window view. */
export function stopShare(state: ShareState, reason: ShareStopReason): ShareState {
  if (state.stopReason === "permissionRevoked") return state;
  if (state.phase === "stopped" && state.stopReason === reason && state.target === null) return state;
  const audit: AuditSummary = Object.freeze({
    event: "shareStopped", reason, discardedInputs: state.inputs.length,
    discardedFrames: state.frames.length, autoFullscreen: false,
  });
  return immutable({
    retired: state.target && (reason === "closed" || reason === "replaced")
      ? Object.freeze({ ...state.retired, [windowKey(state.target)]: state.target.generation })
      : state.retired,
    phase: "stopped", target: null, epoch: state.epoch + 1, inputs: EMPTY_ITEMS,
    frames: EMPTY_ITEMS, fullscreen: false, stopReason: reason, audit,
  });
}

/** Keep sharing only while the refreshed catalog still holds the exact identity. */
export function reconcileWindow(
  state: ShareState, catalog: readonly SyntheticWindow[],
): ShareState {
  if (state.target === null) return state;
  const match = matchWindow(catalog, state.target);
  if (match.ok) {
    if (match.window.title === state.target.title) return state;
    return immutable({ ...state, target: match.window });
  }
  const target = state.target;
  const replaced = match.reason === "ambiguous" || match.reason === "invalid"
    || catalog.some(entry => {
      const window = readSyntheticWindow(entry);
      return window?.applicationId === target.applicationId && window.windowId === target.windowId
        && window.generation !== target.generation;
    });
  return stopShare(state, replaced ? "replaced" : "closed");
}
