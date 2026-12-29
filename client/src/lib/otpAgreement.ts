import { appLockAgreement } from "./appLockAgreement.ts";

export function otpAgreement(frontend: unknown, native: unknown, idleMs: number | null): boolean {
  if (frontend === null) return native === undefined;
  return (frontend === "allow" || frontend === "deny")
    && frontend === native
    && idleMs !== null
    && appLockAgreement(idleMs, idleMs);
}
