export function appLockLimit(
  raw: string | undefined,
  platform: string | undefined,
  profile: string | null,
  excluded: readonly string[],
  mode?: string,
): number | null {
  if (mode !== undefined && mode !== "0" && mode !== "1") {
    throw new Error("RETE_APP_LOCK_MODULE must be 0 or 1 when set");
  }
  if ((mode === "0" && raw !== undefined) || (mode === "1" && raw === undefined)) {
    throw new Error("RETE_APP_LOCK_MODULE conflicts with RETE_APP_LOCK_IDLE_SECONDS");
  }
  if (raw === undefined) return null;

  if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 86_400) {
    throw new Error("RETE_APP_LOCK_IDLE_SECONDS must be an integer from 1 to 86400 without leading zeros");
  }
  if (platform !== "macos" || (profile !== "full" && profile !== "controller") || excluded.includes("core.ui-shell")) {
    throw new Error("RETE_APP_LOCK_IDLE_SECONDS requires a macOS full or controller build with core.ui-shell");
  }
  return Number(raw) * 1_000;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function validateAppLockCandidate(input: unknown): void {
  const seed = record(input);
  const candidates = seed?.candidates;
  if (seed?.schema_version !== 1 || !Array.isArray(candidates)) {
    throw new Error("Invalid ui.app-lock candidate seed");
  }
  const matches = candidates.map(record).filter(
    (row) => row?.github === 141 || record(row?.module)?.id === "ui.app-lock",
  );
  const row = matches[0];
  const module = record(row?.module);
  const roles = module?.roles;
  const local = record(module?.platforms)?.local;
  const dependencies = module?.depends_on;
  if (
    matches.length !== 1 || row?.github !== 141 || module?.id !== "ui.app-lock" ||
    row.status !== "candidate" || row.tier !== "free" ||
    module.schema_version !== 1 || module.kind !== "Optional" ||
    module.default_enabled !== false || module.entitlement !== null ||
    !Array.isArray(roles) || roles.length !== 1 || roles[0] !== "Local" ||
    !Array.isArray(local) || !local.includes("Macos") ||
    !Array.isArray(dependencies) || !dependencies.some((value) => {
      const dependency = record(value);
      const build = record(dependency?.build_when);
      return dependency?.module === "core.ui-shell" &&
        dependency.for_role === "Local" && dependency.target_role === "Local" &&
        build?.for_role === "Local" && Array.isArray(build.platforms) && build.platforms.includes("Macos");
    })
  ) {
    throw new Error("Invalid ui.app-lock candidate seed");
  }
}
