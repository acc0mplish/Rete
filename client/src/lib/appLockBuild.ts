export function appLockLimit(
  raw: string | undefined,
  platform: string | undefined,
  profile: string | null,
  excluded: readonly string[],
): number | null {
  if (raw === undefined) return null;

  if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 86_400) {
    throw new Error("RETE_APP_LOCK_IDLE_SECONDS must be an integer from 1 to 86400 without leading zeros");
  }
  if (platform !== "macos" || (profile !== "full" && profile !== "controller") || excluded.includes("core.ui-shell")) {
    throw new Error("RETE_APP_LOCK_IDLE_SECONDS requires a macOS full or controller build with core.ui-shell");
  }
  return Number(raw) * 1_000;
}
