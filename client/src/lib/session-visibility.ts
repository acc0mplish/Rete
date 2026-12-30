import { accessProblem, captureAccess, closedReasonCode, type Access, type VisibilityAccessContext } from "./session-restore-guard.ts";
export type { VisibilityAccessContext } from "./session-restore-guard.ts";

/** Pure tab-hiding rules. Callers own the session lifecycle; no store or API side effects here. */
export type VisibilityLanguage = "en" | "ko";
export interface VisibilitySession {
  readonly transportEpoch?: number;
  readonly id: string; readonly kind: string; readonly server?: string; readonly code?: string; readonly state?: string;
  readonly closedReason?: { readonly kind: string } | null; readonly sid?: number | null; readonly mode?: string;
  readonly initialMode?: string; readonly hostKey?: string | null; readonly viewOnly?: boolean; readonly viewOnlyLocked?: boolean | null;
  readonly viewOnlyPending?: boolean; readonly displays?: readonly { readonly index?: number; readonly name?: string }[];
  readonly shown?: readonly number[]; readonly currentDisplay?: number; readonly allDisplays?: boolean;
  readonly scaleMode?: string; readonly zoom?: number; readonly application?: boolean; readonly appWindow?: { readonly id?: number; readonly title?: string } | null;
  readonly extension?: { readonly width?: number; readonly height?: number; readonly position?: string } | null;
  readonly termState?: string; readonly setTabHidden?: (hidden: boolean) => void;
  readonly termError?: { readonly error?: string } | null; readonly setInteractive?: (interactive: boolean) => void;
  readonly setVisible?: (visible: boolean, consoleHidden?: boolean) => void; readonly setForeground?: (foreground: boolean) => void;
}
export interface VisibilityState { readonly sessions: readonly VisibilitySession[]; readonly parkedTabs: readonly VisibilitySession[] }
type Monitor = { readonly complete: boolean; readonly all: boolean | null; readonly selected: string | null; readonly shown: readonly (string | null)[] | null; readonly appWindow: string | null; readonly extension: string | null };
export interface SessionVisibilitySnapshot {
  readonly transportEpoch?: number;
  readonly id: string; readonly kind: string; readonly server: string | null; readonly code: string | null; readonly hostKey: string | null;
  readonly initialMode: string | null; readonly generation: number | null; readonly control: boolean | null; readonly mode: string | null;
  readonly closedReason: string | null; readonly terminalEnd: "expired" | "ended" | null;
  readonly locked: boolean | null; readonly pending: boolean; readonly monitor: Monitor | null;
  readonly scale: { readonly mode: string | null; readonly zoom: number | null } | null; readonly access: Access | null;
}
export type RestoreDisabledReason = "notParked" | "replaced" | "stale" | "notLive" | "ended" | "revoked" | "expired" | "generation" | "monitor" | "scale" | "access";
export type RestoreDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: RestoreDisabledReason; readonly text: string };

const reasonText: Record<RestoreDisabledReason, Record<VisibilityLanguage, string>> = {
  notParked: { en: "This tab is no longer hidden.", ko: "이 탭은 더 이상 숨겨져 있지 않습니다." },
  replaced: { en: "The hidden session was replaced, so this tab cannot be restored.", ko: "숨긴 세션 대상이 교체되어 이 탭을 복원할 수 없습니다." },
  stale: { en: "The session state needed to safely restore this tab is unavailable.", ko: "탭을 안전하게 복원할 세션 상태를 확인할 수 없습니다." },
  notLive: { en: "The session is not connected right now, so this tab cannot be restored.", ko: "세션이 현재 연결되어 있지 않아 이 탭을 복원할 수 없습니다." },
  ended: { en: "The session has ended, so this tab cannot be restored.", ko: "세션이 종료되어 이 탭을 복원할 수 없습니다." },
  revoked: { en: "Access to this session was revoked, so the tab cannot be restored.", ko: "이 세션의 접근 권한이 철회되어 탭을 복원할 수 없습니다." },
  expired: { en: "Access to this session expired, so the tab cannot be restored.", ko: "이 세션의 접근 권한이 만료되어 탭을 복원할 수 없습니다." },
  generation: { en: "The session reconnected with a new connection generation; hide it again before restoring.", ko: "세션 연결 세대가 바뀌어 복원할 수 없습니다. 다시 숨긴 뒤 복원하세요." },
  monitor: { en: "The session is on a different monitor or window than when it was hidden.", ko: "숨길 때와 다른 모니터 또는 창을 보고 있어 복원할 수 없습니다." },
  scale: { en: "The session display scale changed while the tab was hidden.", ko: "탭을 숨긴 뒤 화면 배율이 바뀌어 복원할 수 없습니다." },
  access: { en: "Session access or control permission changed while the tab was hidden.", ko: "탭을 숨긴 뒤 세션 접근 또는 제어 권한이 바뀌어 복원할 수 없습니다." },
};
export const restoreDisabledReasonText = (reason: RestoreDisabledReason, language: VisibilityLanguage) => reasonText[reason][language];
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const stringOrNull = (value: unknown): string | null => typeof value === "string" ? value : null;

function captureMonitor(session: VisibilitySession): Monitor {
  const displays = Array.isArray(session.displays) ? session.displays : null;
  const shown = Array.isArray(session.shown) ? session.shown : null;
  const all = typeof session.allDisplays === "boolean" ? session.allDisplays : null;
  const current = isFiniteNumber(session.currentDisplay) ? session.currentDisplay : null;
  const nameAt = (index: number) => {
    const display = displays?.[index];
    return Number.isSafeInteger(display?.index) && display?.name
      ? JSON.stringify([index, display.index, display.name]) : null;
  };
  const selected = current === null ? null : nameAt(current);
  const mapped = shown?.map(nameAt) ?? null;
  const window = session.appWindow;
  const appWindow = window && isFiniteNumber(window.id) ? String(window.id) : null;
  let extension: string | null = null;
  let extensionComplete = true;
  if (session.extension) {
    if (isFiniteNumber(session.extension.width) && isFiniteNumber(session.extension.height)) {
      extension = `${session.extension.width}\u0000${session.extension.height}\u0000${String(session.extension.position ?? "")}`;
    } else extensionComplete = false;
  }
  return {
    complete: all !== null && current !== null && extensionComplete && !!mapped?.length && (!window || appWindow !== null) &&
      ((!!session.application && !window && displays?.length === 0) || (selected !== null && mapped.every(Boolean))),
    all, selected, shown: mapped, appWindow, extension,
  };
}

export function captureSessionVisibility(target: VisibilitySession, access?: VisibilityAccessContext | null): SessionVisibilitySnapshot | null {
  if (!target || typeof target.id !== "string" || typeof target.kind !== "string") return null;
  const desktop = target.kind === "desktop";
  return {
    transportEpoch: target.transportEpoch, id: target.id, kind: target.kind, server: stringOrNull(target.server), code: stringOrNull(target.code),
    hostKey: typeof target.hostKey === "string" && target.hostKey ? target.hostKey : null,
    initialMode: stringOrNull(target.initialMode), generation: isFiniteNumber(target.sid) ? target.sid : null,
    control: typeof target.viewOnly === "boolean" ? target.viewOnly : null, mode: stringOrNull(target.mode),
    closedReason: stringOrNull(target.closedReason?.kind), terminalEnd: terminalEnd(target),
    locked: typeof target.viewOnlyLocked === "boolean" ? target.viewOnlyLocked : null,
    pending: target.viewOnlyPending === true, monitor: desktop ? captureMonitor(target) : null,
    scale: desktop ? { mode: stringOrNull(target.scaleMode), zoom: isFiniteNumber(target.zoom) ? target.zoom : null } : null,
    access: captureAccess(access),
  };
}

function terminalEnd(target: VisibilitySession) {
  if (target.kind !== "terminal") return null;
  if (target.termError?.error === "expired") return "expired";
  return target.termState === "exited" ? "ended" : null;
}

const snapshots = new WeakMap<object, SessionVisibilitySnapshot>();
const accessContexts = new WeakMap<object, VisibilityAccessContext>();
export function refreshParkedAccess(target: object, access: VisibilityAccessContext) {
  const original = snapshots.get(target);
  if (!original) return;
  accessContexts.set(target, access);
  if (!original.access) snapshots.set(target, { ...original, access: captureAccess(access) });
}
export const parkedVisibilitySnapshot = (target: object) => snapshots.get(target);
export function forgetHiddenSession(target: object) {
  snapshots.delete(target);
  accessContexts.delete(target);
}
/** Release held input and record the exact state a later restore must match. */
export function prepareHiddenSession(target: VisibilitySession, access?: VisibilityAccessContext | null, consoleHidden = false): SessionVisibilitySnapshot | null {
  snapshots.delete(target);
  if (access) accessContexts.set(target, access);
  else accessContexts.delete(target);
  let snapshot = captureSessionVisibility(target, access);
  if (target.setTabHidden) target.setTabHidden(true);
  else target.setInteractive?.(false);
  target.setVisible?.(false, consoleHidden);
  target.setForeground?.(false);
  // Foreground loss synchronously unwinds temporary viewer fit. Keep the original target.
  if (snapshot?.scale?.mode === "localFit") {
    snapshot = { ...snapshot, scale: captureSessionVisibility(target)?.scale ?? null };
  }
  if (snapshot) snapshots.set(target, snapshot);
  return snapshot;
}

const denied = (reason: RestoreDisabledReason, language: VisibilityLanguage): RestoreDecision =>
  ({ allowed: false, reason, text: restoreDisabledReasonText(reason, language) });
const sameList = (a: readonly (string | null)[] | null, b: readonly (string | null)[] | null) =>
  !!a && !!b && a.length === b.length && a.every((value, index) => value === b[index]);

export function restoreDecision(target: VisibilitySession, state: VisibilityState, options: {
  snapshot?: SessionVisibilitySnapshot | null; access?: VisibilityAccessContext | null; now?: number; language?: VisibilityLanguage;
} = {}): RestoreDecision {
  const language = options.language ?? "en";
  const now = isFiniteNumber(options.now) ? options.now : Date.now();
  if (!state || !Array.isArray(state.sessions) || !Array.isArray(state.parkedTabs)) return denied("stale", language);
  if (!state.parkedTabs.includes(target)) return denied("notParked", language);
  if (!state.sessions.includes(target) || state.sessions.some((session) => session !== target && session.id === target.id)) return denied("replaced", language);
  if (target.kind !== "desktop" && target.kind !== "terminal") return denied("stale", language);
  const snapshot = options.snapshot === undefined ? snapshots.get(target) : options.snapshot;
  if (!snapshot) return denied("stale", language);
  const desktop = target.kind === "desktop";
  if (snapshot.id !== target.id || snapshot.kind !== target.kind || snapshot.server === null || snapshot.code === null) {
    return denied(snapshot.id === target.id && snapshot.kind === target.kind ? "stale" : "replaced", language);
  }
  if (target.server !== snapshot.server || target.code !== snapshot.code) return denied("replaced", language);
  const hostKey = typeof target.hostKey === "string" && target.hostKey ? target.hostKey : null;
  if (snapshot.hostKey !== hostKey) return denied("replaced", language);
  if (snapshot.initialMode !== null && target.initialMode !== snapshot.initialMode) return denied("replaced", language);
  const reasonKind = stringOrNull(target.closedReason?.kind);
  if (reasonKind && closedReasonCode(reasonKind) !== "ended") return denied(closedReasonCode(reasonKind), language);
  if (target.state === "closed") return denied("ended", language);
  if (target.state !== "live") return denied("notLive", language);
  const closure = snapshot.closedReason ?? reasonKind;
  if (closure) return denied(closedReasonCode(closure), language);
  const end = terminalEnd(target) ?? snapshot.terminalEnd;
  if (end) return denied(end, language);
  if (desktop && (typeof target.viewOnly !== "boolean" || snapshot.control === null)) return denied("stale", language);
  const control = typeof target.viewOnly === "boolean" ? target.viewOnly : null;
  if (snapshot.control !== null && control !== snapshot.control) {
    return denied(snapshot.control === false && control === true ? "revoked" : "access", language);
  }
  if (snapshot.mode !== null && target.mode !== snapshot.mode) return denied("access", language);
  if (target.viewOnlyPending || snapshot.pending) return denied("access", language);
  if (snapshot.locked !== (target.viewOnlyLocked ?? null) || (target.viewOnlyLocked && !control)) {
    return denied(target.viewOnlyLocked === true ? "revoked" : "access", language);
  }
  const access = options.access === undefined ? accessContexts.get(target) : options.access;
  const accessReason = accessProblem(snapshot.access, captureAccess(access), now);
  if (accessReason) return denied(accessReason, language);
  if (snapshot.access?.sessionId != null && snapshot.access.sessionId !== target.id) return denied("replaced", language);
  if (snapshot.access && !access && snapshot.access.state !== "unsupported") return denied("access", language);
  if (!snapshot.hostKey || !snapshot.server || !snapshot.code || snapshot.generation === null || !Number.isSafeInteger(snapshot.generation)
    || snapshot.generation < 0 || !Number.isSafeInteger(target.sid)) return denied("stale", language);
  if (snapshot.transportEpoch !== undefined && !Number.isSafeInteger(snapshot.transportEpoch)) return denied("stale", language);
  if (snapshot.generation !== target.sid || snapshot.transportEpoch !== target.transportEpoch) return denied("generation", language);
  if (desktop) {
    if (!snapshot.monitor?.complete || !snapshot.scale || snapshot.scale.mode === null || snapshot.scale.zoom === null) return denied("stale", language);
    const monitor = captureMonitor(target);
    if (!monitor.complete) return denied("stale", language);
    if (monitor.all !== snapshot.monitor.all || monitor.selected !== snapshot.monitor.selected ||
      !sameList(monitor.shown, snapshot.monitor.shown) || monitor.appWindow !== snapshot.monitor.appWindow ||
      monitor.extension !== snapshot.monitor.extension) return denied("monitor", language);
    const scaleMode = stringOrNull(target.scaleMode);
    const zoom = isFiniteNumber(target.zoom) ? target.zoom : null;
    if (scaleMode === null || zoom === null) return denied("stale", language);
    if (scaleMode !== snapshot.scale.mode || zoom !== snapshot.scale.zoom) return denied("scale", language);
  }
  return { allowed: true };
}
