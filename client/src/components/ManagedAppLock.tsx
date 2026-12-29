import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { createAppLockController } from "../lib/appLockController";
import { getLang, useLang } from "../lib/i18n";
import { createOtpLockBridge } from "../lib/otpLockBridge";
import { AppLockBoundary } from "./AppLockBoundary";
import { OtpLockContext } from "./otpLockContext";

const otpEnabled = import.meta.env.RETE_DESKTOP
  && typeof __RETE_OTP_POLICY__ !== "undefined"
  && (__RETE_OTP_POLICY__ === "allow" || __RETE_OTP_POLICY__ === "deny");
const otpLock = otpEnabled ? createOtpLockBridge(invoke) : null;

export default function ManagedAppLock({ children, idleMs }: { children: ReactNode; idleMs: number }) {
  const lang = useLang();
  const [controller] = useState(() => {
    const lock = createAppLockController(
      {
        moduleEnabled: true,
        userIdleMs: null,
        orgMaxIdleMs: idleMs,
        verifierReady: true,
        recoveryReady: true,
      },
      async (): Promise<boolean> => otpLock
        ? otpLock.verify(lock)
        : (await invoke<boolean>("verify_app_owner")) === true,
      async () => {
        window.alert(getLang() === "ko"
          ? "본인 확인을 다시 눌러 재시도하세요. macOS 인증 창에서 계정 암호를 선택할 수 있습니다. 계속 실패하면 관리자에게 문의하세요."
          : "Select Verify identity to retry. You can choose your macOS account password in the system prompt. If verification still fails, contact your administrator.");
      },
      () => Math.floor(performance.now()),
    );
    return lock;
  });

  useLayoutEffect(() => otpLock?.mount(controller), [controller]);

  return (
    <AppLockBoundary controller={controller} lang={lang}>
      {otpEnabled
        ? <OtpLockContext.Provider value={controller}>{children}</OtpLockContext.Provider>
        : children}
    </AppLockBoundary>
  );
}
