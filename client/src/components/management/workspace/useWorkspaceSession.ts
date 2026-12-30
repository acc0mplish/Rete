import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { workspaceSession } from "../../../../management/workspace/session.ts";

type SessionRequest = { action: "current" | "login"; revision?: never } | { action: "logout"; revision: string };
type AuthState =
  | { kind: "signed-out" }
  | { kind: "authenticated"; revision: string }
  | { kind: "pending" | "error"; request: SessionRequest };

const current = { action: "current" } as const;
const checking = { kind: "pending", request: current } as const;

function openChannel() {
  try {
    return new BroadcastChannel("rete-organization-workspace");
  } catch {
    return undefined;
  }
}

export function useWorkspaceAuth() {
  const [auth, setAuth] = useState<AuthState>(checking);
  const stopResume = useRef<() => void>(() => {});
  const dispatch = useRef<(request: SessionRequest) => void>(() => {});

  useLayoutEffect(() => {
    const channel = openChannel();
    let active: AbortController | undefined;
    let revision: string | undefined;
    let hidden = document.hidden;
    let generation = 0;
    let blurred = false;
    let observeInvalidation: ((scope: string) => void) | undefined;

    function clear() {
      revision = undefined;
      active?.abort();
      active = undefined;
    }

    function invalidate(event: MessageEvent) {
      const scope = event.data?.scopeRevision;
      if (event.data?.action !== "invalidate" || typeof scope !== "string" ||
          scope.length !== 32 || !/^[0-9a-f]{32}$/.test(scope)) return;
      if (active) observeInvalidation?.(scope);
      else if (revision === scope) void run(current, scope, true);
    }

    function signedOut(loggedOutScope?: string) {
      revision = undefined;
      setAuth({ kind: "signed-out" });
      if (!loggedOutScope) return;
      try {
        channel?.postMessage({ action: "invalidate", scopeRevision: loggedOutScope });
      } catch {
        // Local sign-out still applies when messaging is unavailable.
      }
    }

    async function run(request: SessionRequest, expected?: string, rechecking = false) {
      if (active) return;
      const controller = new AbortController();
      const { signal } = controller;
      active = controller;
      const started = generation;
      // The initial current request has no known scope until its response arrives.
      const invalidated = new Set<string>();
      let overflow = false;
      observeInvalidation = request.action === "logout" ? undefined : scope => {
        if (expected && scope !== expected) return;
        if (invalidated.size < 8) invalidated.add(scope);
        else overflow = true;
      };
      revision = undefined;
      const pending = { kind: "pending", request } as const;
      if (request.action === "logout" || expected) flushSync(() => setAuth(pending));
      else setAuth(pending);

      try {
        const result = await workspaceSession(request.action, request.revision, signal);
        if (signal.aborted) return;
        if (result === null) {
          signedOut(request.revision);
        } else if (expected && expected !== result) {
          setAuth({ kind: "error", request: current });
        } else if (overflow || invalidated.has(result) || (!hidden && started !== generation)) {
          // A message is only a hint. Require a fresh server result before showing rows.
          if (rechecking || overflow) {
            setAuth({ kind: "error", request: current });
            return;
          }
          active = undefined;
          void run(current, result, true);
        } else if (hidden) {
          revision = result;
          setAuth(checking);
        } else {
          revision = result;
          setAuth({ kind: "authenticated", revision });
        }
      } catch {
        if (signal.aborted) return;
        if (request.action === "logout") {
          try {
            const result = await workspaceSession("current", undefined, signal);
            if (signal.aborted) return;
            if (result === null) signedOut(request.revision);
            else setAuth({ kind: "error", request: result === request.revision ? request : current });
            return;
          } catch {
            if (signal.aborted) return;
          }
        }
        setAuth({ kind: "error", request: request.action === "login" ? current : request });
      } finally {
        if (active === controller) {
          active = undefined;
          observeInvalidation = undefined;
        }
      }
    }

    function suspend() {
      if (hidden) return;
      hidden = true;
      generation++;
      if (revision) flushSync(() => setAuth(checking));
    }

    function resume() {
      if (document.hidden || (!hidden && !blurred)) return;
      if (blurred && active) generation++;
      hidden = blurred = false;
      if (revision) void run(current, revision);
    }

    function blur() {
      blurred = true;
    }

    function visibility() {
      if (document.hidden) suspend();
      else resume();
    }

    stopResume.current = () => { revision = undefined; };
    dispatch.current = request => void run(request);
    channel?.addEventListener("message", invalidate);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", resume);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", visibility);
    void run(current);
    return () => {
      stopResume.current = () => {};
      dispatch.current = () => {};
      clear();
      channel?.removeEventListener("message", invalidate);
      channel?.close();
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  return {
    auth,
    run: (request: SessionRequest) => dispatch.current(request),
    onEnded: () => stopResume.current(),
  };
}
