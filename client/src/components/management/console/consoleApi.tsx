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

const REFRESH_THROTTLE_MS = 30_000;
const MAX_REFRESHES_PER_WINDOW = 4;

type RefreshKind = "session" | "scope";

// Ephemeral module memory only: throttles automatic refresh across remounts
// without persisting session revisions anywhere.
const refreshLog = new Map<string, number>();
let refreshWindowStart = 0;
let refreshWindowCount = 0;

function pruneRefreshLog(now: number): void {
  for (const [key, expiresAt] of refreshLog) {
    if (expiresAt <= now) refreshLog.delete(key);
  }
  if (now - refreshWindowStart >= REFRESH_THROTTLE_MS) {
    refreshWindowStart = now;
    refreshWindowCount = 0;
  }
}

function claimRefresh(
  kind: RefreshKind,
  sessionRevision: string,
  scopeRevision: string,
): boolean {
  const now = Date.now();
  pruneRefreshLog(now);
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

export type ConsoleApiProviderProps = {
  readonly sessionRevision: string;
  readonly scopeRevision: string;
  readonly onRefresh: () => void;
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
  ko = true,
  children,
}: ConsoleApiProviderProps) {
  const identity = JSON.stringify([sessionRevision, scopeRevision]);
  const latest = useRef({ sessionRevision, scopeRevision, identity, onRefresh });
  latest.current = { sessionRevision, scopeRevision, identity, onRefresh };

  const inFlight = useRef<Set<AbortController>>(new Set());
  const [denial, setDenial] = useState<Denial | null>(null);

  useEffect(() => {
    setDenial(null);
    const controllers = inFlight.current;
    return () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, [identity]);

  const api = useCallback<ConsoleApi>(async <T,>(
    action: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const {
      sessionRevision: activeSessionRevision,
      scopeRevision: activeScopeRevision,
      identity: activeIdentity,
    } = latest.current;
    if (typeof action !== "string" || action.trim() === "") {
      throw new ConsoleError(400, "invalid-action");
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
    if (latest.current.identity !== activeIdentity) throw abortError();

    const controller = new AbortController();
    inFlight.current.add(controller);
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    const cleanup = () => {
      signal?.removeEventListener("abort", abortFromCaller);
      inFlight.current.delete(controller);
    };
    const aborted = () =>
      controller.signal.aborted ||
      signal?.aborted === true ||
      latest.current.identity !== activeIdentity;

    let encoded: string;
    try {
      encoded = JSON.stringify({ action, payload: payload ?? {} });
    } catch {
      cleanup();
      throw new ConsoleError(400, "invalid-payload");
    }

    const triggerRefresh = (kind: RefreshKind) => {
      const current = latest.current;
      if (current.identity !== activeIdentity) return;
      if (!claimRefresh(kind, activeSessionRevision, activeScopeRevision)) return;
      current.onRefresh();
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
          triggerRefresh("session");
        } else if (status === 403) {
          if (isStaleIdentityCode(code)) {
            triggerRefresh(code === "stale-session" ? "session" : "scope");
          } else {
            setDenial({ action, code });
          }
        } else if (isStaleIdentityCode(code)) {
          triggerRefresh(code === "stale-session" ? "session" : "scope");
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
        triggerRefresh("scope");
        throw new ConsoleError(409, "stale-scope");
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
            <code>{denial.action} · {denial.code}</code>
          </div>
          <button type="button" onClick={() => setDenial(null)}>
            {ko ? "닫기" : "Dismiss"}
          </button>
        </div>
      )}
    </ConsoleApiContext.Provider>
  );
}
