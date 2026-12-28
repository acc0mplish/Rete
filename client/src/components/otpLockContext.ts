import { createContext } from "react";
import type { createAppLockController } from "../lib/appLockController";

declare global {
  const __RETE_OTP_POLICY__: "allow" | "deny" | null | undefined;
}

export const OtpLockContext = /* @__PURE__ */ createContext<ReturnType<typeof createAppLockController> | null>(null);
