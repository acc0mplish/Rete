import type { ExtensionResolution, QualitySettings, SavedDevice } from "./api";
import {
  extensionResolution, followsScreen, requestsPairing, validControlCode, validPairing,
  type ExtensionChoice, type ResolutionDraft,
} from "./connection-form.ts";
import { devicePlatform, sameDevice } from "./devices.ts";
import type { DesktopMode } from "./session";
import type { Draft, RelayState, Session, store } from "./store";

export const savedDeviceModes = ["desktop", "viewOnly", "extension", "application", "terminal"] as const;
export type SavedDeviceMode = Draft["mode"];
export type SavedDeviceBlock = "stale" | "relay" | "busy" | "modePending" | "unsupported" | "quality" | "pairing" | "resolution" | "capacity";

type State = Pick<ReturnType<typeof store.get>,
  "view" | "confirm" | "selectedServer" | "servers" | "savingServers" | "devices" | "draft" | "sessions" | "decoders">;
export type SavedDeviceTarget = { device: SavedDevice; relay: RelayState };
type Options = { server: string; pairing: string | null };
type DesktopOptions = Options & { mode: DesktopMode; extension?: ExtensionChoice };
export interface SavedDeviceDispatch {
  get: () => State;
  supports: (mode: SavedDeviceMode) => boolean;
  quality: (state: State, device: SavedDevice, mode: DesktopMode) => QualitySettings | null;
  atCapacity: (sessions: Session[], replacing: boolean) => boolean;
  readScreen: () => Promise<ExtensionResolution>;
  focus: (id: string) => void;
  openSession: (code: string, quality: QualitySettings, options: DesktopOptions) => Promise<void>;
  openTerminal: (code: string, options: Options, stillCurrent: () => boolean) => Promise<void>;
}

export function extensionChoice(draft: ResolutionDraft, screen?: ExtensionResolution): ExtensionChoice | undefined {
  const size = extensionResolution(draft, screen);
  return size ? { ...size, follow: followsScreen(draft), position: draft.position ?? "right" } : undefined;
}

function relayMatches(current: RelayState | undefined, expected: RelayState) {
  return current?.server === expected.server && current.link === expected.link
    && current.fingerprint === expected.fingerprint;
}

function targetState(state: State, target: SavedDeviceTarget) {
  const { device, relay } = target;
  const currentRelay = state.servers.find((item) => item.server === state.selectedServer);
  if (state.view !== "home" || state.confirm || state.selectedServer !== device.server ||
      !relayMatches(currentRelay, relay) || !state.devices.includes(device) || !validControlCode(device.code)) {
    return { block: "stale" } as const;
  }
  if (state.savingServers || !currentRelay?.link || currentRelay.status.state !== "connected") {
    return { block: "relay" } as const;
  }
  return { block: null } as const;
}

function supportsTarget(deps: SavedDeviceDispatch, state: State, device: SavedDevice, mode: SavedDeviceMode) {
  const active = state.sessions.find((session) => session.kind === "desktop" &&
    session.state !== "closed" && session.hostPlatform && sameDevice(session, device));
  const platform = (active?.kind === "desktop" ? active.hostPlatform : null) ?? devicePlatform(device.os);
  if (!deps.supports(mode)) return false;
  if (mode === "application") return platform === "windows";
  if (mode === "extension") return platform === "windows" || platform === "mac";
  if (mode === "terminal") return platform !== "android" && platform !== "ios";
  return mode !== "desktop" || platform !== "ios";
}

export function matchingDesktop(sessions: Session[], id: Pick<SavedDevice, "server" | "code">, mode: DesktopMode) {
  // App connections each get their own picker and tab.
  if (mode === "application") return undefined;
  let closed: Session | undefined;
  for (const session of sessions) {
    if (session.kind !== "desktop" || session.mode !== mode || !sameDevice(session, id)) continue;
    if (session.state !== "closed") return session;
    closed ??= session;
  }
  return closed;
}

// A pending control request still reports viewOnly. Hiding the match would open a duplicate.
export function viewOnlyPending(sessions: Session[], id: Pick<SavedDevice, "server" | "code">, mode: SavedDeviceMode) {
  return mode === "viewOnly" && sessions.some((s) => s.kind === "desktop" && s.state !== "closed"
    && s.mode === "viewOnly" && s.viewOnlyPending && sameDevice(s, id));
}

function prepare(deps: SavedDeviceDispatch, state: State, target: SavedDeviceTarget, mode: SavedDeviceMode) {
  const { device } = target;
  const { block } = targetState(state, target);
  if (block) return { block };
  if (state.draft.busy) return { block: "busy" } as const;
  if (!supportsTarget(deps, state, device, mode)) return { block: "unsupported" } as const;

  if (viewOnlyPending(state.sessions, device, mode)) return { block: "modePending" } as const;
  const matching = mode === "terminal" ? undefined : matchingDesktop(state.sessions, device, mode);
  if (matching && matching.state !== "closed") return { focus: matching.id };
  if (deps.atCapacity(state.sessions, !!matching)) return { block: "capacity" } as const;

  const sameCode = state.draft.code === device.code;
  const pairing = sameCode ? state.draft.pairing : "";
  if ((pairing || (sameCode && requestsPairing(state.draft.error?.kind))) && !validPairing(pairing)) {
    return { block: "pairing" } as const;
  }

  const options = { server: device.server, pairing: pairing || null };
  if (mode === "terminal") return { options };
  const quality = deps.quality(state, device, mode);
  return quality ? { options, quality } : { block: "quality" } as const;
}

export function savedDeviceBlock(deps: SavedDeviceDispatch, target: SavedDeviceTarget, mode: SavedDeviceMode, state = deps.get()) {
  return prepare(deps, state, target, mode).block;
}

function watchDraft(draft: Draft) {
  const { code, pairing, preset, mode, busy, resolution } = draft;
  const error = draft.error?.kind;
  const { local, width, height, position, landscape, followCustom } = resolution;
  return (current: Draft) => current === draft && current.code === code && current.pairing === pairing
    && current.preset === preset && current.mode === mode && current.busy === busy && current.error?.kind === error
    && current.resolution === resolution && resolution.local === local && resolution.width === width
    && resolution.height === height && resolution.position === position && resolution.landscape === landscape
    && resolution.followCustom === followCustom;
}

export async function dispatchSavedDevice(
  deps: SavedDeviceDispatch, target: SavedDeviceTarget, mode: SavedDeviceMode,
  stillSelected: () => boolean = () => true,
): Promise<SavedDeviceBlock | undefined> {
  if (!stillSelected()) return "stale";
  const initial = deps.get();
  const draft = initial.draft;
  const sameDraft = watchDraft(draft);
  let request = prepare(deps, initial, target, mode);
  let extension: ExtensionChoice | undefined;
  if (mode === "extension" && request.quality) {
    const resolution = draft.resolution;
    let screen: ExtensionResolution | undefined;
    let screenFailed = false;
    try {
      if (resolution.local || followsScreen(resolution)) screen = await deps.readScreen();
    } catch {
      screenFailed = true;
    }
    const current = deps.get();
    if (!stillSelected() || !sameDraft(current.draft)) return "stale";
    request = prepare(deps, current, target, mode);
    if (request.block) return request.block;
    if (request.quality) {
      if (screenFailed) return "resolution";
      extension = extensionChoice(resolution, screen);
      if (!extension) return "resolution";
    }
  }
  if (request.block) return request.block;
  if (request.focus) {
    deps.focus(request.focus);
  } else if (mode === "terminal" && request.options) {
    const { options } = request;
    let blocked: SavedDeviceBlock | undefined;
    let ownsPendingDraft = false;
    let samePendingDraft = sameDraft;
    const opening = deps.openTerminal(target.device.code, options, () => {
      const current = deps.get();
      if (!stillSelected() || !samePendingDraft(current.draft)) {
        blocked = "stale";
        return false;
      }
      // The terminal reserves the form synchronously before loading its module.
      const ready = ownsPendingDraft ? { ...current, draft: { ...current.draft, busy: false } } : current;
      blocked = prepare(deps, ready, target, mode).block;
      return !blocked;
    });
    const pending = deps.get().draft;
    if (pending !== draft && pending.busy && pending.mode === mode && pending.code === target.device.code
        && pending.pairing === (options.pairing ?? "") && pending.error === null
        && pending.preset === draft.preset && pending.resolution === draft.resolution) {
      ownsPendingDraft = true;
      samePendingDraft = watchDraft(pending);
    }
    await opening;
    return blocked;
  } else if (mode !== "terminal" && request.options && request.quality) {
    await deps.openSession(target.device.code, request.quality, { ...request.options, mode, ...(extension && { extension }) });
  }
}
