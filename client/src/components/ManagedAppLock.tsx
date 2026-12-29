import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createAppLockController } from "../lib/appLockController";
import { getLang, useLang } from "../lib/i18n";
import { createOtpLockBridge } from "../lib/otpLockBridge";
import { createOtpLockSubscription } from "../lib/otpLockSubscription";
import { AppLockBoundary } from "./AppLockBoundary";
import { OtpLockContext } from "./otpLockContext";

const otpEnabled = import.meta.env.RETE_DESKTOP
  && typeof __RETE_OTP_POLICY__ !== "undefined"
  && (__RETE_OTP_POLICY__ === "allow" || __RETE_OTP_POLICY__ === "deny");
const otpLock = otpEnabled ? createOtpLockBridge(invoke) : null;

export default function ManagedAppLock({ children, idleMs }: { children: ReactNode; idleMs: number }) {
  const lang = useLang();
  const [{ controller, subscription }] = useState(() => {
    const lock = createAppLockController(
      {
        moduleEnabled: true,
        userIdleMs: null,
        orgMaxIdleMs: idleMs,
        verifierReady: true,
        recoveryReady: true,
      },
      async (): Promise<boolean> => otpLock
        ? subscription.verify(() => otpLock.verify(lock))
        : (await invoke<boolean>("verify_app_owner")) === true,
      async () => {
        window.alert(getLang() === "ko"
          ? "본인 확인을 다시 눌러 재시도하세요. macOS 인증 창에서 계정 암호를 선택할 수 있습니다. 계속 실패하면 관리자에게 문의하세요."
          : "Select Verify identity to retry. You can choose your macOS account password in the system prompt. If verification still fails, contact your administrator.");
      },
      () => Math.floor(performance.now()),
    );
    const subscription = createOtpLockSubscription(listen, lock.hide);
    return { controller: lock, subscription };
  });

  const status = useSyncExternalStore(
    subscription.subscribe, subscription.getSnapshot, subscription.getSnapshot,
  );
  useLayoutEffect(() => {
    if (!otpLock) return;
    const unmount = otpLock.mount(controller);
    const unsubscribe = subscription.mount();
    return () => {
      unsubscribe();
      unmount();
    };
  }, [controller, subscription]);

  if (otpEnabled && status !== "ready") {
    const ko = lang === "ko";
    return (
      <section className="app-lock-screen" data-testid="app-lock-screen" lang={lang}>
        <h1>{ko ? "앱 잠김" : "App locked"}</h1>
        <p role="status">{status === "failed"
          ? (ko ? "잠금 알림을 연결할 수 없습니다." : "Could not connect to lock notifications.")
          : (ko ? "잠금 알림 연결 중…" : "Connecting to lock notifications…")}</p>
        {status === "failed" && (
          <button type="button" onClick={subscription.retry}>{ko ? "다시 시도" : "Retry"}</button>
        )}
      </section>
    );
  }

  return (
    <AppLockBoundary controller={controller} lang={lang}>
      {otpEnabled
        ? <OtpLockContext.Provider value={controller}>{children}</OtpLockContext.Provider>
        : children}
    </AppLockBoundary>
  );
}
