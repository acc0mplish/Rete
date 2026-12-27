import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../src/components/management/ManagementShell.tsx";
import type { LoginState, ScopeRevision } from "../src/components/management/contracts.ts";
import { inventory, postLogout } from "./inventory.ts";
import "./page.css";

const SESSION_CHANNEL = "rete-management-session";
const CLIENTS = "#/manage/clients";
const LOGIN = "#/manage/login";
const LOGOUT_FAILED: LoginState = { kind: "error", error: { status: 503, code: "unavailable" } };

function Console() {
  const [active, setActive] = useState(() => document.visibilityState === "visible");
  const [revision, setRevision] = useState(0);
  const [blocked, setBlocked] = useState<LoginState>();
  const scope = useRef<ScopeRevision | undefined>(undefined);
  const liveInventory = useMemo<typeof inventory>(() => ({
    ...inventory,
    async getSession(request) {
      const result = await inventory.getSession(request);
      if (!request.signal?.aborted && result.ok) scope.current = result.data.scopeRevision;
      return result;
    },
  }), []);
  const pending = useRef<AbortController | null>(null);
  const sessionChannel = useRef<BroadcastChannel | null>(null);

  const logout = async (mode: "initial" | "retry" | "revalidate") => {
    pending.current?.abort();
    const attempt = new AbortController();
    pending.current = attempt;
    setBlocked({ kind: "checking" });
    try {
      const checkSession = () => inventory.getSession({ signal: attempt.signal });
      let session = mode === "initial" ? undefined : await checkSession();
      if (attempt.signal.aborted) return;
      const sameScope = session?.ok && scope.current && session.data.scopeRevision === scope.current;
      if (mode === "initial" || (mode === "retry" && sameScope)) {
        const posted = await postLogout();
        if (attempt.signal.aborted) return;
        if (!posted) throw new Error("Logout was not confirmed");
        sessionChannel.current?.postMessage("logout");
        session = await checkSession();
        if (attempt.signal.aborted) return;
      }
      if (!session) throw new Error("Missing session check");
      // A different scope starts a fresh console. Only 401 confirms sign-out.
      const changed = session.ok && session.data.scopeRevision &&
        session.data.scopeRevision !== scope.current;
      if (!changed && (session.ok || session.error.status !== 401)) {
        throw new Error("Session is not confirmed signed out");
      }
      pending.current = null;
      scope.current = undefined;
      setBlocked(undefined);
      setRevision(value => value + 1);
    } catch {
      if (!attempt.signal.aborted) setBlocked(LOGOUT_FAILED);
    }
  };

  useEffect(() => {
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    sessionChannel.current = channel;
    const reset = (visible: boolean, route?: string) => {
      const hash = window.location.hash;
      if (route || hash.startsWith(CLIENTS + "/")) history.replaceState(null, "", route ?? CLIENTS);
      flushSync(() => {
        setActive(visible);
        setRevision(value => value + 1);
      });
    };
    const hide = () => reset(false);
    const revalidate = () => reset(document.visibilityState === "visible");
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) revalidate();
    };
    const onSessionChange = ({ data }: MessageEvent) => {
      if (data !== "logout" && data !== "sign-in") return;
      reset(document.visibilityState === "visible", data === "logout" ? LOGIN : undefined);
      if (pending.current) void logout("revalidate");
    };
    channel.addEventListener("message", onSessionChange);
    // Direct /auth/login navigations have no local marker. Never echo a received event.
    channel.postMessage("sign-in");
    window.addEventListener("focus", revalidate);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      pending.current?.abort();
      sessionChannel.current = null;
      channel.close();
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, []);

  const signIn = () => window.location.assign("/auth/login");
  const onLogout = () => {
    if (blocked?.kind !== "checking") void logout(pending.current ? "retry" : "initial");
  };

  return active ? <ManagementShell key={revision} inventory={liveInventory} blocked={blocked}
    onSignIn={signIn} onLogout={onLogout} /> : null;
}

const container = document.getElementById("rete-management");
if (!container) throw new Error("Management console mount point is missing");
createRoot(container).render(<Console />);
