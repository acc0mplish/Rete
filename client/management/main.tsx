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
  // Capture the entry location before the shell renders and normalizes an empty hash.
  const enteredAtRoot = useRef(atRecoveryRoot());
  const channel = useRef<ReturnType<typeof openSessionChannel> | null>(null);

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
    setChecking(previous => preserve && previous !== "blocking" ? "background" : "blocking");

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
    window.addEventListener("focus", revalidate);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", revalidate);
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
      window.clearInterval(interval);
      channel.current?.close();
      channel.current = null;
    };
  }, [check, exportGate]);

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
