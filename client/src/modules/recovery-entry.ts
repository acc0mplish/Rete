// Keep the local transport out of builds without explicit synthetic opt-in.
export const loadRecoveryEntry = import.meta.env.VITE_RETE_RECOVERY_SYNTHETIC === "1"
  ? () => import("../lib/recovery-transport.ts")
  : null;
