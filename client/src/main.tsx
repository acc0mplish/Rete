import { lazy, StrictMode, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
// 最先应用外观（浅色 / 深色），第一帧就是对的颜色
import "./lib/theme";
import { App, AppContent } from "./App";
import { appLockAgreement } from "./lib/appLockAgreement";
import { getLang } from "./lib/i18n";
import { otpAgreement } from "./lib/otpAgreement";
import { store } from "./lib/store";
import { createSessionProviderRegistry } from "./lib/session-provider-registry.ts";
import { installSessionProviderRegistration } from "./lib/session-provider-entry.ts";
import {
  fetchOrganizationSession,
  logoutOrganization,
  OrganizationBar,
  OrganizationLogin,
  organizationStrings,
  type OrganizationUser,
} from "./components/OrganizationLogin";
import { setViewerRevision, viewerRevision } from "./lib/viewerRevision";
import "./styles.css";
import "./glass.css";
import "./home.css";
import "./components/sessionRedesign.css";
import "./components/terminalTabs.css";
import "./components/OrganizationLogin.css";

declare const __RETE_APP_LOCK_MS__: number | null | undefined;
declare const __RETE_OTP_POLICY__: "allow" | "deny" | null | undefined;

function otpMetadataMatches(policy: unknown): boolean {
  const markers = document.querySelectorAll<HTMLMetaElement>('meta[name="rete-otp-policy"]');
  if (policy === null) return markers.length === 0;
  return markers.length === 1
    && document.head.contains(markers[0])
    && markers[0].getAttribute("content") === policy;
}

const idleMs = typeof __RETE_APP_LOCK_MS__ === "undefined" ? null : __RETE_APP_LOCK_MS__;
const otpPolicy = typeof __RETE_OTP_POLICY__ === "undefined" ? null : __RETE_OTP_POLICY__;
const native = window as Window & {
  __RETE_NATIVE_LOCK_MS__?: unknown;
  __RETE_NATIVE_OTP_POLICY__?: unknown;
};
const lockMismatch = (import.meta.env.RETE_DESKTOP || isTauri()) && (
  !appLockAgreement(idleMs, native.__RETE_NATIVE_LOCK_MS__)
  || !otpAgreement(otpPolicy, native.__RETE_NATIVE_OTP_POLICY__, idleMs)
  || !otpMetadataMatches(otpPolicy)
);
const ManagedAppLock = idleMs != null ? lazy(() => import("./components/ManagedAppLock")) : null;

// Organization accounts are only for the HTTPS web console (not Tauri/desktop); the personal edition is identified by /organization/session returning 404
const webOrgEligible = !(import.meta.env.RETE_DESKTOP || isTauri())
  && typeof window !== "undefined"
  && window.location.protocol === "https:";

const ActiveViewFilter = import.meta.env.VITE_RETE_VIEW_FILTER === "1"
  ? lazy(() => import("./components/ViewFilter").then((module) => ({ default: module.ActiveViewFilter })))
  : null;

const sessionProviders = createSessionProviderRegistry(store);
export const registerSessionProviders = sessionProviders.register;
const removeProviderRegistration = installSessionProviderRegistration(registerSessionProviders);
if (import.meta.hot) import.meta.hot.dispose(() => {
  removeProviderRegistration();
  sessionProviders.dispose();
});
const browserFileDrop = import.meta.env.VITE_RETE_BROWSER_FILE_DROP === "1"
  && !(import.meta.env.RETE_DESKTOP || isTauri())
  ? sessionProviders.fileDrop
  : undefined;

// Product host bridge for optional session OCR/print tools (#171). The
// dynamic import keeps disabled tools out of the bundle.
let removeSessionToolHost: (() => void) | undefined;
if (import.meta.env.VITE_RETE_SCREEN_OCR === "1" || import.meta.env.VITE_RETE_LOCAL_PRINT === "1") {
  void import("./lib/session-tool-host-tauri.ts")
    .then((module) => module.installProductSessionToolHost())
    .then((cleanup) => { removeSessionToolHost = cleanup; })
    .catch(() => {});
  if (import.meta.hot) import.meta.hot.dispose(() => removeSessionToolHost?.());
}

// 仅开发模式：方便用 DevTools / 自动化脚本查看会话状态（例如测量音画同步）
if (import.meta.env.DEV && !lockMismatch) Object.assign(window, { __rete: { store } });

const content = (
  <>
    <AppContent sessionServices={sessionProviders.services} browserFileDrop={browserFileDrop} />
    {ActiveViewFilter && <Suspense fallback={null}><ActiveViewFilter /></Suspense>}
  </>
);

function PersonalShell({ bar }: { bar?: ReactNode }) {
  return (
    <App>
      <StrictMode>
        {ManagedAppLock && idleMs != null ? (
          <Suspense fallback={null}>
            <ManagedAppLock idleMs={idleMs}>{content}</ManagedAppLock>
          </Suspense>
        ) : content}
      </StrictMode>
      {bar}
    </App>
  );
}

const ORG_SESSION_POLL_MS = 5_000;

type OrgGateState =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "personal" }
  | { phase: "signedOut" }
  | { phase: "signedIn"; user: OrganizationUser };

function OrganizationGate() {
  const [state, setState] = useState<OrgGateState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(false);
  const reloading = useRef(false);
  const text = organizationStrings();

  // Logout / forced sign-out / account switch: clear public version and reload full page, discard old connection and queue
  const hardReload = (next: OrgGateState) => {
    if (reloading.current) return;
    reloading.current = true;
    setViewerRevision(null);
    setState(next);
    window.location.reload();
    window.setTimeout(() => {
      reloading.current = false;
    }, 1500);
  };

  // Probe the session before rendering App; only then allow opening the WebSocket
  useEffect(() => {
    if (!webOrgEligible) return;
    let cancelled = false;
    setViewerRevision(null);
    void fetchOrganizationSession().then((result) => {
      if (cancelled) return;
      if (result.kind === "personal") {
        setState({ phase: "personal" });
      } else if (result.kind === "signedOut") {
        setState({ phase: "signedOut" });
      } else {
        setViewerRevision(result.user.revision);
        setState({ phase: "signedIn", user: result.user });
      }
    }, () => {
      if (!cancelled) setState({ phase: "error" });
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // When logged in, observe the session: forced logout, expiry, or account switch (version change) clears old content and reloads
  useEffect(() => {
    if (state.phase !== "signedIn") return;
    const current = state.user;
    let stopped = false;
    let checking = false;
    const check = async () => {
      if (stopped || checking || reloading.current || document.visibilityState === "hidden") return;
      checking = true;
      try {
        const result = await fetchOrganizationSession();
        if (stopped || reloading.current) return;
        const stillCurrent = result.kind === "signedIn"
          && result.user.id === current.id
          && result.user.revision === current.revision
          && viewerRevision() === current.revision;
        if (!stillCurrent) {
          stopped = true;
          hardReload({ phase: "signedOut" });
        }
      } catch {
        // Temporarily unreachable: keep the current session and retry on the next check
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void check(), ORG_SESSION_POLL_MS);
    const onWake = () => {
      if (document.visibilityState === "visible") void check();
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [state]);

  const signOut = async () => {
    if (busy || reloading.current) return;
    setBusy(true);
    setActionError(false);
    try {
      await logoutOrganization();
      setBusy(false);
      hardReload({ phase: "signedOut" });
    } catch {
      setBusy(false);
      setActionError(true);
    }
  };

  if (state.phase === "loading") {
    return (
      <div className="org-screen" role="status" aria-live="polite">
        <p className="org-status">{text.loading}</p>
      </div>
    );
  }
  if (state.phase === "error") {
    return (
      <div className="org-screen" role="alert">
        <div className="org-card org-card--status">
          <p className="org-error">{text.probeError}</p>
          <button
            type="button"
            className="org-button org-primary"
            data-testid="org-retry"
            onClick={() => {
              setState({ phase: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            {text.retry}
          </button>
        </div>
      </div>
    );
  }
  if (state.phase === "signedOut") {
    return (
      <OrganizationLogin
        onSignedIn={(user) => {
          setViewerRevision(user.revision);
          setState({ phase: "signedIn", user });
        }}
      />
    );
  }
  const bar = state.phase === "signedIn" ? (
    <OrganizationBar
      user={state.user}
      busy={busy}
      error={actionError}
      onLogout={() => void signOut()}
      onSwitch={() => void signOut()}
    />
  ) : null;
  return <PersonalShell bar={bar} />;
}

createRoot(document.getElementById("root")!).render(
  lockMismatch ? (
    <div role="alert" data-testid="app-lock-mismatch">
      {getLang() === "ko"
        ? "앱 잠금 설정이 일치하지 않습니다. 관리자에게 앱을 다시 빌드해 달라고 요청하세요."
        : "App lock settings do not match. Ask your administrator to rebuild the app."}
    </div>
  ) : webOrgEligible ? <OrganizationGate /> : <PersonalShell />,
);
