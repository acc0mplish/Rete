import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ManagementShell, hasProtectedClientBrowseEntry } from "../src/components/management/ManagementShell.tsx";
import { LiveOrganizationWorkspace } from "../src/components/management/workspace/LiveOrganizationWorkspace.tsx";
import {
  AuditExportGuardContext, createAuditExportGate,
} from "../src/components/management/console/auditExportGuard.ts";
import type { InventoryError, LoadState, ManagementSession } from "../src/components/management/contracts.ts";
import { inventory, postLogout, readConsoleSession } from "./inventory.ts";
import { compareLogoutSession, openSessionChannel } from "./sessionChannel.ts";
import type { ConsoleIdentity } from "./sessionChannel.ts";
import { expiryDelay } from "./sessionExpiry.ts";
import {
  RECOVERY_PATH, consumeRecoveryReturn, shouldReturnToRecovery,
} from "./workspace/recoveryReturn.ts";
import "./page.css";
import "./portal.css";

declare const __RETE_MANAGEMENT_RECOVERY__: boolean;
declare const __RETE_MANAGEMENT_ORGANIZATION_WORKSPACE__: boolean;
const WORKSPACE_ENABLED = typeof __RETE_MANAGEMENT_ORGANIZATION_WORKSPACE__ === "boolean" &&
  __RETE_MANAGEMENT_ORGANIZATION_WORKSPACE__ === true;

const CLIENTS = "#/manage/clients";
const UNAVAILABLE: InventoryError = { status: 503, code: "unavailable" };
const MIN_EXPIRY_RECOVERY_MS = 1_000;
type SessionDeadline = { deadline: number; expiryRecheck: boolean };
type ConsoleSession = LoadState<ManagementSession> & { readonly sessionRevision?: string };
// Structural Navigation API shapes: the DOM lib does not type `navigate`.
type TraverseNavigateEvent = Event & {
  readonly navigationType?: unknown;
  readonly destination?: { readonly sameDocument?: unknown } | null;
};
type NavigateListener = (event: TraverseNavigateEvent) => void;
type NavigateEventTarget = {
  addEventListener(type: "navigate", listener: NavigateListener): void;
  removeEventListener(type: "navigate", listener: NavigateListener): void;
};
type NavigationHost = Window & { readonly navigation?: unknown };
type FocusCapture = {
  readonly element: HTMLElement;
  readonly revision: string;
  readonly scopeRevision: string;
  readonly hash: string;
  competed: boolean;
  release: () => void;
};
type HistoryStateRecord = Record<string, unknown>;
const HISTORY_MARKER = "__reteManagementConsoleEntry";
const HISTORY_MARKER_VALUE = "owned";

function plainHistoryState(state: unknown): HistoryStateRecord | null {
  if (state === null) return {};
  if (typeof state !== "object" || Array.isArray(state)) return null;
  const prototype = Object.getPrototypeOf(state);
  return prototype === Object.prototype || prototype === null ? state as HistoryStateRecord : null;
}

function hasHistoryMarker(state: unknown): boolean {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return false;
  return Object.hasOwn(state, HISTORY_MARKER) &&
    (state as HistoryStateRecord)[HISTORY_MARKER] === HISTORY_MARKER_VALUE;
}

function mergeHistoryMarker(state: unknown): HistoryStateRecord | null {
  const plain = plainHistoryState(state);
  if (!plain) return null;
  return { ...plain, [HISTORY_MARKER]: HISTORY_MARKER_VALUE };
}

function canRestoreFocus(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if (element.matches(":disabled") || element.getAttribute("aria-disabled") === "true") return false;
  if (element.closest("[inert], [hidden]")) return false;
  const view = element.ownerDocument.defaultView;
  if (view) {
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  // Layout-less environments report no rects for any element; elsewhere require one.
  const hasLayout = element.ownerDocument.documentElement.getClientRects().length > 0;
  return !hasLayout || element.getClientRects().length > 0;
}

// /me is JSON. Object key order is immaterial, but list order and all metadata matter.
function samePayload(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key =>
    Object.hasOwn(right, key) && samePayload(Reflect.get(left, key), Reflect.get(right, key)));
}

function atRecoveryRoot(): boolean {
  return window.location.pathname === "/" && window.location.search === "" && window.location.hash === "";
}

function Console() {
  const [active, setActive] = useState(() => document.visibilityState === "visible");
  const [exportGate] = useState(() => createAuditExportGate());
  const activeRef = useRef(document.visibilityState === "visible");
  const [generation, setGeneration] = useState(0);
  const [checking, setChecking] = useState<"blocking" | "background" | null>("blocking");
  const [session, setSession] = useState<ConsoleSession>({ kind: "loading" });
  const [logoutFailed, setLogoutFailed] = useState(false);
  const [sessionDeadline, setSessionDeadline] = useState<SessionDeadline | null>(null);
  const [expiryWarning, setExpiryWarning] = useState(false);
  const [lightTheme, setLightTheme] = useState(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches === true);
  const identity = useRef<ConsoleIdentity | null>(null);
  const pendingLogout = useRef<ConsoleIdentity | null>(null);
  const request = useRef<AbortController | null>(null);
  const logoutAttempt = useRef(false);
  const expiryRecheckPending = useRef(false);
  const refreshQueued = useRef(false);
  const recoveryReturnChecked = useRef(false);
  const focusCapture = useRef<FocusCapture | null>(null);
  const checkingRef = useRef<"blocking" | "background" | null>("blocking");
  // Capture the entry location before the shell renders and normalizes an empty hash.
  const enteredAtRoot = useRef(atRecoveryRoot());
  const channel = useRef<ReturnType<typeof openSessionChannel> | null>(null);

  const clearFocusCapture = () => {
    const capture = focusCapture.current;
    if (!capture) return;
    capture.release();
    focusCapture.current = null;
  };

  const captureFocus = () => {
    if (focusCapture.current || pendingLogout.current || logoutAttempt.current) return;
    const currentIdentity = identity.current;
    if (!currentIdentity || document.visibilityState !== "visible" || !activeRef.current) return;
    const activeElement = document.activeElement;
    if (!(activeElement instanceof HTMLElement) || activeElement === document.body ||
      activeElement === document.documentElement || !canRestoreFocus(activeElement)) return;
    const capture: FocusCapture = {
      element: activeElement,
      revision: currentIdentity.revision,
      scopeRevision: currentIdentity.scopeRevision,
      hash: window.location.hash,
      competed: false,
      release: () => undefined,
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target === capture.element || target === document.body || target === document.documentElement) return;
      capture.competed = true;
    };
    document.addEventListener("focusin", onFocusIn, true);
    capture.release = () => document.removeEventListener("focusin", onFocusIn, true);
    focusCapture.current = capture;
  };

  const check = useCallback(async (
    mode: "refresh" | "initial" | "retry", background = false, expiryRecheck = false,
  ) => {
    exportGate.invalidate();
    if (logoutAttempt.current) {
      if (mode === "refresh") refreshQueued.current = true;
      return;
    }
    const target = pendingLogout.current ?? (mode === "initial" ? identity.current : null);
    if (mode !== "refresh" && !target) return;
    if (mode !== "refresh") pendingLogout.current = target;
    logoutAttempt.current = mode !== "refresh";
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    expiryRecheckPending.current = expiryRecheck;
    setSessionDeadline(null);
    setExpiryWarning(false);
    // A focus event may supersede a manual refresh, but must not reopen its panels.
    const preserve = background && !target && identity.current !== null;
    const previousChecking = checkingRef.current;
    const nextChecking = preserve && previousChecking !== "blocking" ? "background" : "blocking";
    if (nextChecking === "background" && previousChecking !== "background") captureFocus();
    if (nextChecking !== "background") clearFocusCapture();
    checkingRef.current = nextChecking;
    setChecking(nextChecking);

    const read = async (): Promise<Awaited<ReturnType<typeof readConsoleSession>> & { deadline?: number }> => {
      try {
        return await readConsoleSession(controller.signal);
      } catch {
        return { result: { ok: false, error: UNAVAILABLE } as const, revision: null };
      }
    };
    const readLatest = async () => {
      refreshQueued.current = false;
      let observation = await read();
      while (refreshQueued.current && !controller.signal.aborted) {
        refreshQueued.current = false;
        observation = await read();
      }
      return observation;
    };
    const classify = ({ result, revision, deadline }: Awaited<ReturnType<typeof read>>) => {
      const recoveryAllowed = !expiryRecheck ||
        (deadline !== undefined && deadline - performance.now() > MIN_EXPIRY_RECOVERY_MS);
      const current = recoveryAllowed && result.ok && revision
        ? { revision, scopeRevision: result.data.scopeRevision } : null;
      return { current, error: result.ok ? UNAVAILABLE : result.error };
    };
    const post = async (revision: string) => {
      const sent = await postLogout(revision).catch(() => false);
      if (sent && !controller.signal.aborted) channel.current?.send("logout");
    };

    if (mode === "initial" && target) await post(target.revision);
    if (controller.signal.aborted) return;
    let observation = await readLatest();
    if (controller.signal.aborted) return;
    let { current, error } = classify(observation);
    if (mode === "retry" && target && compareLogoutSession(target, current, error.status) === "same") {
      await post(target.revision);
      if (controller.signal.aborted) return;
      observation = await readLatest();
      if (controller.signal.aborted) return;
      ({ current, error } = classify(observation));
    }

    request.current = null;
    logoutAttempt.current = false;
    expiryRecheckPending.current = false;
    const comparison = target && compareLogoutSession(target, current, error.status);
    let reopenExport = false;
    if (comparison === "same" || comparison === "unknown") {
      setLogoutFailed(true);
    } else {
      pendingLogout.current = null;
      setLogoutFailed(false);
      const previous = identity.current;
      const sameSession = previous && current && previous.revision === current.revision &&
        previous.scopeRevision === current.scopeRevision;
      if (previous && !sameSession) {
        // Keep the marker so the remounted shell routes protected lists and details to organization.
        if (window.location.hash.startsWith(CLIENTS + "/") && !hasProtectedClientBrowseEntry()) {
          history.replaceState(null, "", CLIENTS);
        }
        setGeneration(value => value + 1);
      }
      identity.current = current;
      if (current && observation.result.ok) {
        const data = observation.result.data;
        if (observation.deadline !== undefined) {
          setSessionDeadline({ deadline: observation.deadline, expiryRecheck });
        }
        // A fresh wrapper reloads the fleet without resetting unchanged panel inputs.
        setSession(last => ({
          kind: "ready", refreshing: false,
          sessionRevision: current.revision,
          data: preserve && sameSession && last.kind === "ready" && samePayload(last.data, data)
            ? last.data : data,
        }));
        reopenExport = !controller.signal.aborted && !refreshQueued.current &&
          activeRef.current && document.visibilityState === "visible";
      } else {
        setSession({ kind: "error", error });
      }
    }
    checkingRef.current = null;
    setChecking(null);
    if (reopenExport) exportGate.reset();
  }, [exportGate]);

  useLayoutEffect(() => {
    if (!active || checking || !sessionDeadline) return;
    const { deadline, expiryRecheck } = sessionDeadline;
    let timer: number | undefined;
    const update = (fromTimer: boolean) => {
      if (document.visibilityState !== "visible" || request.current || logoutAttempt.current ||
        expiryRecheckPending.current) return;
      const now = performance.now();
      const { warning, delay } = expiryDelay(deadline, now);
      if (!fromTimer && expiryRecheck && deadline - now <= MIN_EXPIRY_RECOVERY_MS) {
        setSessionDeadline(null);
        setExpiryWarning(false);
        setSession({ kind: "error", error: UNAVAILABLE });
        return;
      }
      if (delay === 0) {
        const expire = () => void check("refresh", true, true);
        if (fromTimer) flushSync(expire);
        else expire();
        return;
      }
      setExpiryWarning(warning);
      timer = window.setTimeout(() => update(true), Math.ceil(delay));
    };
    update(false);
    return () => window.clearTimeout(timer);
  }, [active, check, checking, sessionDeadline]);

  useEffect(() => {
    const hide = () => {
      activeRef.current = false;
      exportGate.invalidate();
      clearFocusCapture();
      flushSync(() => {
        setActive(false);
        setSessionDeadline(null);
        setExpiryWarning(false);
      });
    };
    const revalidate = () => {
      if (document.visibilityState !== "visible") {
        hide();
        return;
      }
      activeRef.current = true;
      flushSync(() => {
        void check("refresh", true, expiryRecheckPending.current);
        setActive(true);
      });
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) revalidate();
    };
    // Same-document back/forward restores a protected route with no focus or /me
    // until the interval fires. Revalidate synchronously from the navigate event
    // so the background gate hides and inerts the restored route before reveal.
    const onNavigate: NavigateListener = (event) => {
      if (event.navigationType !== "traverse" || event.destination?.sameDocument !== true) return;
      revalidate();
    };
    const navigation = (window as unknown as NavigationHost).navigation;
    const navigationTarget: NavigateEventTarget | null =
      typeof navigation === "object" && navigation !== null &&
      typeof (navigation as { addEventListener?: unknown }).addEventListener === "function"
        ? navigation as unknown as NavigateEventTarget : null;
    let fallbackCleanup: (() => void) | null = null;
    window.addEventListener("focus", revalidate);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", revalidate);
    if (navigationTarget !== null) {
      navigationTarget.addEventListener("navigate", onNavigate);
    } else {
      // Without Navigation API, tag app-owned history entries so popstate to a
      // tagged entry is a traversal. A fresh hash entry is untagged when its
      // popstate arrives, so suppress that popstate only when provably new (a
      // same-document hash link click or a history length increase) and tag it
      // immediately. Ambiguous untagged traversal fails safe and revalidates.
      const browserHistory = window.history;
      const rawReplaceState = browserHistory.replaceState;
      const rawPushState = browserHistory.pushState;
      const replaceWasOwn = Object.hasOwn(browserHistory, "replaceState");
      const pushWasOwn = Object.hasOwn(browserHistory, "pushState");
      let knownLength = browserHistory.length;
      let hashClickIntent: string | null = null;
      let settleClick: ((clickEvent: Event) => void) | null = null;
      const clearSettleClick = () => {
        if (settleClick === null) return;
        window.removeEventListener("click", settleClick);
        settleClick = null;
      };
      const tagCurrentEntry = () => {
        knownLength = browserHistory.length;
        if (hasHistoryMarker(browserHistory.state)) return;
        const merged = mergeHistoryMarker(browserHistory.state);
        if (merged === null) return;
        rawReplaceState.call(browserHistory, merged, "", window.location.href);
      };
      const wrappedReplaceState: History["replaceState"] = (data, unused, url) => {
        let next: unknown = data;
        if (hasHistoryMarker(browserHistory.state) && !hasHistoryMarker(data)) {
          const merged = mergeHistoryMarker(data);
          if (merged !== null) next = merged;
        }
        if (url === undefined) rawReplaceState.call(browserHistory, next, unused);
        else rawReplaceState.call(browserHistory, next, unused, url);
      };
      const wrappedPushState: History["pushState"] = (data, unused, url) => {
        if (url === undefined) rawPushState.call(browserHistory, data, unused);
        else rawPushState.call(browserHistory, data, unused, url);
        tagCurrentEntry();
      };
      // A plain same-document hash link click is a new entry, never a traversal.
      const onHashLinkClick = (event: MouseEvent) => {
        clearSettleClick();
        hashClickIntent = null;
        if (event.defaultPrevented || event.button !== 0 ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const target = event.target;
        const anchor = target instanceof Element ? target.closest("a[href]") : null;
        if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute("download")) return;
        const anchorTarget = anchor.getAttribute("target");
        if (anchorTarget !== null && anchorTarget !== "" && anchorTarget !== "_self") return;
        let url: URL;
        try {
          url = new URL(anchor.href, window.location.href);
        } catch {
          return;
        }
        if (url.origin !== window.location.origin ||
            url.pathname !== window.location.pathname || url.search !== window.location.search ||
            url.hash === window.location.hash) return;
        hashClickIntent = url.hash;
        const settle = (clickEvent: Event) => {
          clearSettleClick();
          if (clickEvent === event && event.defaultPrevented) hashClickIntent = null;
        };
        settleClick = settle;
        window.addEventListener("click", settle);
      };
      const onPopState = () => {
        const state = browserHistory.state;
        if (hasHistoryMarker(state)) {
          hashClickIntent = null;
          knownLength = browserHistory.length;
          revalidate();
          return;
        }
        if (plainHistoryState(state) !== null) {
          const intent = hashClickIntent;
          hashClickIntent = null;
          const pushed = browserHistory.length > knownLength;
          if (pushed || (intent !== null && window.location.hash === intent)) {
            tagCurrentEntry();
            return;
          }
          tagCurrentEntry();
          revalidate();
          return;
        }
        hashClickIntent = null;
        knownLength = browserHistory.length;
        revalidate();
      };
      const onHashChange = () => {
        hashClickIntent = null;
        tagCurrentEntry();
      };
      browserHistory.replaceState = wrappedReplaceState;
      browserHistory.pushState = wrappedPushState;
      window.addEventListener("click", onHashLinkClick, true);
      window.addEventListener("popstate", onPopState);
      window.addEventListener("hashchange", onHashChange);
      tagCurrentEntry();
      fallbackCleanup = () => {
        clearSettleClick();
        hashClickIntent = null;
        window.removeEventListener("click", onHashLinkClick, true);
        window.removeEventListener("popstate", onPopState);
        window.removeEventListener("hashchange", onHashChange);
        if (browserHistory.replaceState === wrappedReplaceState) {
          if (replaceWasOwn) browserHistory.replaceState = rawReplaceState;
          else Reflect.deleteProperty(browserHistory, "replaceState");
        }
        if (browserHistory.pushState === wrappedPushState) {
          if (pushWasOwn) browserHistory.pushState = rawPushState;
          else Reflect.deleteProperty(browserHistory, "pushState");
        }
      };
    }
    const interval = window.setInterval(revalidate, 60_000);
    channel.current = openSessionChannel(revalidate);
    channel.current.send("sign-in");
    if (document.visibilityState === "visible") void check("refresh");
    return () => {
      exportGate.invalidate();
      request.current?.abort();
      logoutAttempt.current = false;
      expiryRecheckPending.current = false;
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", revalidate);
      if (navigationTarget !== null) navigationTarget.removeEventListener("navigate", onNavigate);
      else fallbackCleanup?.();
      clearFocusCapture();
      window.clearInterval(interval);
      channel.current?.close();
      channel.current = null;
    };
  }, [check, exportGate]);

  useLayoutEffect(() => {
    const capture = focusCapture.current;
    if (!capture || checking !== null) return;
    if (!active) {
      clearFocusCapture();
      return;
    }
    const currentIdentity = identity.current;
    const activeElement = document.activeElement;
    const noCompetingFocus = activeElement === null || activeElement === document.body ||
      activeElement === document.documentElement || activeElement === capture.element;
    const restorable = !capture.competed && noCompetingFocus &&
      document.visibilityState === "visible" && activeRef.current &&
      !logoutAttempt.current && !pendingLogout.current && !logoutFailed &&
      session.kind === "ready" && currentIdentity !== null &&
      currentIdentity.revision === capture.revision &&
      currentIdentity.scopeRevision === capture.scopeRevision &&
      session.sessionRevision === capture.revision &&
      session.data.scopeRevision === capture.scopeRevision &&
      window.location.hash === capture.hash &&
      canRestoreFocus(capture.element);
    clearFocusCapture();
    if (restorable && document.activeElement !== capture.element) {
      capture.element.focus({ preventScroll: true });
    }
  }, [active, checking, logoutFailed, session]);

  useEffect(() => {
    if (typeof __RETE_MANAGEMENT_RECOVERY__ !== "boolean" || !__RETE_MANAGEMENT_RECOVERY__) return;
    if (checking !== null || session.kind === "loading") return;
    if (recoveryReturnChecked.current) return;
    recoveryReturnChecked.current = true;
    // Consume the marker once, before deciding: a post-login hash change
    // (for example to a console route) must leave the marker spent so it
    // cannot fire later, and only an exact root location may redirect.
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      storage = null;
    }
    const marker = consumeRecoveryReturn(storage, Date.now());
    if (!shouldReturnToRecovery({
      enabled: true,
      marker,
      ready: session.kind === "ready",
      logoutFailed,
      enteredAtRoot: enteredAtRoot.current,
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
    })) return;
    window.location.replace(RECOVERY_PATH);
  }, [checking, logoutFailed, session.kind]);

  const refresh = useCallback(() => void check("refresh"), [check]);
  const sessionLost = useCallback(() => void check("refresh", true), [check]);
  const signIn = () => window.location.assign("/auth/login");
  const logout = () => void check(pendingLogout.current ? "retry" : "initial");
  useEffect(() => {
    if (import.meta.env.VITE_RETE_REDESIGN !== "1") return;
    const media = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!media) return;
    const update = () => setLightTheme(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const redesign = import.meta.env.VITE_RETE_REDESIGN === "1";
  const workspace = WORKSPACE_ENABLED ? LiveOrganizationWorkspace : null;
  const redesignedWorkspace = redesign && workspace !== null;
  const workspacePreserved = redesignedWorkspace && session.kind === "ready" && !logoutFailed &&
    !expiryRecheckPending.current &&
    (checking === "background" || (checking === null && !active));
  const workspaceSessionRevision = workspacePreserved || (active && !checking && !logoutFailed)
    ? session.sessionRevision : undefined;
  const workspaceBlocked = workspacePreserved ? undefined
    : checking ? { kind: "checking" as const }
    : logoutFailed ? { kind: "error" as const, error: UNAVAILABLE }
    : undefined;
  const sessionKey = session.kind === "ready"
    ? `${session.sessionRevision ?? ""}:${session.data.scopeRevision ?? ""}` : "";
  const workspaceKey = redesignedWorkspace ? `${generation}:${sessionKey}` : generation;
  const suspended = !active || (redesignedWorkspace && checking === "background");
  return <div hidden={suspended} inert={suspended}
    aria-busy={redesignedWorkspace && suspended ? true : undefined}
    className={redesign ? "rete-portal" : undefined}
    data-rete-redesign={redesign ? "portal" : undefined}
    data-rete-theme={redesign ? (lightTheme ? "light" : "dark") : undefined}>
    {workspace
      ? <AuditExportGuardContext.Provider value={exportGate}>
          <LiveOrganizationWorkspace key={workspaceKey} inventory={inventory} liveSession={session}
            onRefresh={refresh} onSessionLost={sessionLost}
            sessionRevision={workspaceSessionRevision}
            sessionExpiryWarning={active && !checking && expiryWarning}
            blocked={workspaceBlocked}
            onSignIn={signIn} onLogout={logout} />
        </AuditExportGuardContext.Provider>
      : <ManagementShell key={generation} inventory={inventory} liveSession={session} onRefreshSession={refresh}
          sessionRevision={active && !checking && !logoutFailed ? session.sessionRevision : undefined}
          backgroundCheck={checking === "background"}
          sessionExpiryWarning={active && !checking && expiryWarning}
          blocked={checking ? { kind: "checking" } : logoutFailed ? { kind: "error", error: UNAVAILABLE } : undefined}
          onSignIn={signIn} onLogout={logout} />}
  </div>;
}

const container = document.getElementById("rete-management");
if (!container) throw new Error("Management console mount point is missing");
createRoot(container).render(<Console />);
