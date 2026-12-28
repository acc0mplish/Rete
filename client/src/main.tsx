import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
// 最先应用外观（浅色 / 深色），第一帧就是对的颜色
import "./lib/theme";
import { App, AppContent } from "./App";
import { store } from "./lib/store";
import "./styles.css";
import "./glass.css";
import "./home.css";

declare const __RETE_APP_LOCK_MS__: number | null | undefined;

const idleMs = typeof __RETE_APP_LOCK_MS__ === "undefined" ? null : __RETE_APP_LOCK_MS__;
const ManagedAppLock = idleMs != null ? lazy(() => import("./components/ManagedAppLock")) : null;

const ActiveViewFilter = import.meta.env.VITE_RETE_VIEW_FILTER === "1"
  ? lazy(() => import("./components/ViewFilter").then((module) => ({ default: module.ActiveViewFilter })))
  : null;

// 仅开发模式：方便用 DevTools / 自动化脚本查看会话状态（例如测量音画同步）
if (import.meta.env.DEV) Object.assign(window, { __rete: { store } });

const content = (
  <>
    <AppContent />
    {ActiveViewFilter && <Suspense fallback={null}><ActiveViewFilter /></Suspense>}
  </>
);

createRoot(document.getElementById("root")!).render(
  <App>
    <StrictMode>
      {ManagedAppLock && idleMs != null ? (
        <Suspense fallback={null}>
          <ManagedAppLock idleMs={idleMs}>{content}</ManagedAppLock>
        </Suspense>
      ) : content}
    </StrictMode>
  </App>,
);
