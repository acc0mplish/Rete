import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

export type ConsoleApi = <T>(
  action: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>;

export class ConsoleError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = "ConsoleError";
    this.status = status;
    this.code = code;
  }
}

const ConsoleApiContext = createContext<ConsoleApi | null>(null);
const ConsoleRevisionContext = createContext("");

const REFRESH_THROTTLE_MS = 30_000;
const MAX_REFRESHES_PER_WINDOW = 4;

type RefreshKind = "session" | "scope" | "session-lost" | "unauthorized";

const SESSION_REVALIDATION_ACTIONS: ReadonlySet<string> = new Set([
  "audit.list",
  "audit.export",
  "analytics.read",
]);

function isSessionRevalidationAction(action: string): boolean {
  return SESSION_REVALIDATION_ACTIONS.has(action);
}

function isPlainForbiddenCode(code: string): boolean {
  return code === "forbidden" || code === "http-403";
}

// Ephemeral module memory only: throttles automatic refresh across remounts
// without persisting session revisions anywhere.
const refreshLog = new Map<string, number>();
let refreshWindowStart = 0;
let refreshWindowCount = 0;
// Real 401 handling has its own throttle so a recent stale-session/scope claim
// cannot suppress a blocking session expiry refresh.
const unauthorizedRefreshLog = new Map<string, number>();
let unauthorizedWindowStart = 0;
let unauthorizedWindowCount = 0;

function pruneRefreshLog(now: number): void {
  for (const [key, expiresAt] of refreshLog) {
    if (expiresAt <= now) refreshLog.delete(key);
  }
  if (now - refreshWindowStart >= REFRESH_THROTTLE_MS) {
    refreshWindowStart = now;
    refreshWindowCount = 0;
  }
  for (const [key, expiresAt] of unauthorizedRefreshLog) {
    if (expiresAt <= now) unauthorizedRefreshLog.delete(key);
  }
  if (now - unauthorizedWindowStart >= REFRESH_THROTTLE_MS) {
    unauthorizedWindowStart = now;
    unauthorizedWindowCount = 0;
  }
}

function claimRefresh(
  kind: RefreshKind,
  sessionRevision: string,
  scopeRevision: string,
): boolean {
  const now = Date.now();
  pruneRefreshLog(now);
  if (kind === "unauthorized") {
    const key = JSON.stringify([kind, sessionRevision]);
    if (unauthorizedRefreshLog.has(key)) return false;
    if (unauthorizedWindowCount >= MAX_REFRESHES_PER_WINDOW) return false;
    unauthorizedRefreshLog.set(key, now + REFRESH_THROTTLE_MS);
    unauthorizedWindowCount += 1;
    return true;
  }
  const key = kind === "session"
    ? JSON.stringify([kind, sessionRevision])
    : JSON.stringify([kind, sessionRevision, scopeRevision]);
  if (refreshLog.has(key)) return false;
  if (refreshWindowCount >= MAX_REFRESHES_PER_WINDOW) return false;
  refreshLog.set(key, now + REFRESH_THROTTLE_MS);
  refreshWindowCount += 1;
  return true;
}

function isStaleIdentityCode(code: string): boolean {
  return code === "stale-scope" || code === "stale-session";
}

function abortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted.", "AbortError") as unknown as Error;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): error is Error {
  return typeof error === "object" && error !== null &&
    (error as { name?: unknown }).name === "AbortError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(parsed: unknown, status: number): string {
  if (isRecord(parsed) && typeof parsed.code === "string" && parsed.code.length > 0) {
    return parsed.code;
  }
  return `http-${status}`;
}

const missingProvider: ConsoleApi = () =>
  Promise.reject(new ConsoleError(500, "console-provider-missing"));

export function useConsoleApi(): ConsoleApi {
  return useContext(ConsoleApiContext) ?? missingProvider;
}

export function useConsoleRevision(): string {
  return useContext(ConsoleRevisionContext);
}

export type ConsoleApiProviderProps = {
  readonly sessionRevision: string;
  readonly scopeRevision: string;
  readonly onRefresh: () => void;
  readonly onSessionLost?: () => void;
  readonly ko?: boolean;
  readonly children: ReactNode;
};

type Denial = {
  readonly action: string;
  readonly code: string;
};

export function ConsoleApiProvider({
  sessionRevision,
  scopeRevision,
  onRefresh,
  onSessionLost,
  ko = true,
  children,
}: ConsoleApiProviderProps) {
  const identity = JSON.stringify([sessionRevision, scopeRevision]);
  const latest = useRef({ sessionRevision, scopeRevision, identity, onRefresh, onSessionLost });
  latest.current = { sessionRevision, scopeRevision, identity, onRefresh, onSessionLost };

  const inFlight = useRef<Set<{ controller: AbortController; detachable: boolean }>>(new Set());
  const issued = useRef<Map<string, { sessionRevision: string; scopeRevision: string; identity: string }>>(new Map());
  const disposed = useRef(false);
  const [denial, setDenial] = useState<Denial | null>(null);

  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
    };
  }, []);

  useEffect(() => {
    setDenial(null);
    const entries = inFlight.current;
    return () => {
      // Reads and unrelated mutations abort when authority is lost. Cleanup for an
      // already-issued request is allowed to finish and is handled by id.
      for (const entry of [...entries]) {
        if (!entry.detachable) {
          entry.controller.abort();
          entries.delete(entry);
        }
      }
    };
  }, [identity]);

  const api = useCallback<ConsoleApi>(async <T,>(
    action: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (typeof action !== "string" || action.trim() === "") {
      throw new ConsoleError(400, "invalid-action");
    }
    const requestId = isRecord(payload) && typeof payload.requestId === "string"
      ? payload.requestId
      : null;
    const issuedEntry = requestId !== null ? issued.current.get(requestId) : undefined;
    const cleanupAction = action === "connection.cancel" || action === "connection.release";
    const openAction = action === "connection.open";
    const issueAction = action === "connection.request";
    const cleanupBound = cleanupAction && issuedEntry !== undefined;
    const openBound = openAction && issuedEntry !== undefined;
    const boundIssued = cleanupBound || openBound;
    const current = latest.current;
    let activeSessionRevision = current.sessionRevision;
    let activeScopeRevision = current.scopeRevision;
    let activeIdentity = current.identity;
    if (cleanupBound && issuedEntry !== undefined) {
      // Cleanup stays bound to the credentials/headers the request was issued with.
      activeSessionRevision = issuedEntry.sessionRevision;
      activeScopeRevision = issuedEntry.scopeRevision;
      activeIdentity = issuedEntry.identity;
    }
    if (!activeSessionRevision) {
      throw new ConsoleError(401, "unauthenticated");
    }
    if (!activeScopeRevision) {
      throw new ConsoleError(401, "missing-scope");
    }
    if (payload !== undefined && !isRecord(payload)) {
      throw new ConsoleError(400, "invalid-payload");
    }
    if (signal?.aborted) throw abortError();
    if (!cleanupBound && latest.current.identity !== activeIdentity) throw abortError();
    // New operations are not sent from an unmounted account; only cleanup for an
    // already-issued request may run after the provider unmounts.
    if (disposed.current && !cleanupBound) throw abortError();
    const detachable = issueAction || boundIssued;

    const controller = new AbortController();
    const entry = { controller, detachable };
    inFlight.current.add(entry);
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    const cleanup = () => {
      signal?.removeEventListener("abort", abortFromCaller);
      inFlight.current.delete(entry);
    };
    const aborted = () =>
      controller.signal.aborted ||
      signal?.aborted === true ||
      (!detachable && (disposed.current || latest.current.identity !== activeIdentity));

    let encoded: string;
    try {
      encoded = JSON.stringify({ action, payload: payload ?? {} });
    } catch {
      cleanup();
      throw new ConsoleError(400, "invalid-payload");
    }

    const triggerRefresh = (kind: RefreshKind) => {
      const active = latest.current;
      if (disposed.current || active.identity !== activeIdentity) return;
      if (!claimRefresh(kind, activeSessionRevision, activeScopeRevision)) return;
      if (kind === "session-lost") (active.onSessionLost ?? active.onRefresh)();
      else active.onRefresh();
    };

    try {
      const response = await fetch("/api/management/console", {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Rete-Session-Revision": activeSessionRevision,
          "X-Rete-Scope-Revision": activeScopeRevision,
        },
        body: encoded,
        signal: controller.signal,
      });
      const text = await response.text();
      if (aborted()) {
        throw abortError();
      }

      let parsed: unknown;
      let malformed = false;
      if (text.length === 0) {
        parsed = undefined;
      } else {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
          malformed = true;
        }
      }

      if (!response.ok) {
        const status = response.status;
        const code = errorCode(parsed, status);
        if (status === 401) {
          triggerRefresh("unauthorized");
        } else if (status === 403) {
          if (isStaleIdentityCode(code)) {
            if (isSessionRevalidationAction(action)) triggerRefresh("session-lost");
            else triggerRefresh(code === "stale-session" ? "session" : "scope");
          } else {
            if (isSessionRevalidationAction(action) && isPlainForbiddenCode(code)) {
              triggerRefresh("session-lost");
            }
            if (!disposed.current) {
              setDenial({ action, code });
            }
          }
        } else if (isStaleIdentityCode(code)) {
          if (isSessionRevalidationAction(action)) triggerRefresh("session-lost");
          else triggerRefresh(code === "stale-session" ? "session" : "scope");
        }
        throw new ConsoleError(status, code);
      }

      if (response.status !== 200) {
        throw new ConsoleError(response.status, "unexpected-status");
      }
      if (malformed || !isRecord(parsed) || typeof parsed.scopeRevision !== "string" ||
        !Object.prototype.hasOwnProperty.call(parsed, "data")) {
        throw new ConsoleError(502, "malformed-response");
      }
      if (parsed.scopeRevision !== activeScopeRevision) {
        if (isSessionRevalidationAction(action)) triggerRefresh("session-lost");
        else triggerRefresh("scope");
        throw new ConsoleError(409, "stale-scope");
      }
      if (issueAction && isRecord(parsed.data) &&
        typeof parsed.data.requestId === "string" && parsed.data.requestId.length > 0) {
        issued.current.set(parsed.data.requestId, {
          sessionRevision: activeSessionRevision,
          scopeRevision: activeScopeRevision,
          identity: activeIdentity,
        });
      }
      return parsed.data as T;
    } catch (error) {
      if (error instanceof ConsoleError) throw error;
      if (isAbortError(error)) throw error;
      if (aborted()) {
        throw abortError();
      }
      throw new ConsoleError(0, "network-error");
    } finally {
      cleanup();
    }
  }, []);

  return (
    <ConsoleApiContext.Provider value={api}>
      <ConsoleRevisionContext.Provider value={identity}>
        {children}
        {denial && (
          <div className="rc-api-denial" role="alert" data-testid="console-permission-denied">
            <div className="rc-api-denial__body">
              <strong>{ko ? "접근 권한이 없습니다" : "Permission denied"}</strong>
              <p>
                {ko
                  ? "이 작업을 수행할 권한이 없습니다."
                  : "You do not have permission for this action."}
              </p>
              <code>
                {denial.action}
                {isPlainForbiddenCode(denial.code) ? ` · ${denial.code}` : ""}
              </code>
            </div>
            <button type="button" onClick={() => setDenial(null)}>
              {ko ? "닫기" : "Dismiss"}
            </button>
          </div>
        )}
      </ConsoleRevisionContext.Provider>
    </ConsoleApiContext.Provider>
  );
}
