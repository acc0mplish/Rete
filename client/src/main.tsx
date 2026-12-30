import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
// 最先应用外观（浅色 / 深色），第一帧就是对的颜色
import "./lib/theme";
import { App, AppContent } from "./App";
import { appLockAgreement } from "./lib/appLockAgreement";
import { getLang } from "./lib/i18n";
import { otpAgreement } from "./lib/otpAgreement";
import { store } from "./lib/store";
import "./styles.css";
import "./glass.css";
import "./home.css";
import "./components/sessionRedesign.css";
import "./components/terminalTabs.css";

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

const ActiveViewFilter = import.meta.env.VITE_RETE_VIEW_FILTER === "1"
  ? lazy(() => import("./components/ViewFilter").then((module) => ({ default: module.ActiveViewFilter })))
  : null;

// 仅开发模式：方便用 DevTools / 自动化脚本查看会话状态（例如测量音画同步）
if (import.meta.env.DEV && !lockMismatch) Object.assign(window, { __rete: { store } });

const content = (
  <>
    <AppContent />
    {ActiveViewFilter && <Suspense fallback={null}><ActiveViewFilter /></Suspense>}
  </>
);

createRoot(document.getElementById("root")!).render(
  lockMismatch ? (
    <div role="alert" data-testid="app-lock-mismatch">
      {getLang() === "ko"
        ? "앱 잠금 설정이 일치하지 않습니다. 관리자에게 앱을 다시 빌드해 달라고 요청하세요."
        : "App lock settings do not match. Ask your administrator to rebuild the app."}
    </div>
  ) : <App>
    <StrictMode>
      {ManagedAppLock && idleMs != null ? (
        <Suspense fallback={null}>
          <ManagedAppLock idleMs={idleMs}>{content}</ManagedAppLock>
        </Suspense>
      ) : content}
    </StrictMode>
  </App>,
);
