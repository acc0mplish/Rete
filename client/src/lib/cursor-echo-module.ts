const MODULE_ID = "ui.cursor";
const LOCAL_ROLE = "Local";

interface CursorOwnerDependency {
  readonly module: string;
  readonly for_role: string;
  readonly target_role: string;
  readonly build_when: {
    readonly platforms: readonly string[];
    readonly roles: readonly string[];
    readonly for_role: string;
  } | null;
  readonly runtime_when: unknown;
}

interface CursorCandidate {
  readonly github: number;
  readonly status: string;
  readonly tier: string;
  readonly module: {
    readonly id: string;
    readonly kind: string;
    readonly roles: readonly string[];
    readonly platforms: { readonly local: readonly string[] };
    readonly depends_on: readonly CursorOwnerDependency[];
    readonly entitlement: unknown;
    readonly default_enabled: boolean;
  };
}

interface ProfileCell {
  readonly id: string;
  readonly platforms: readonly string[];
  readonly expected_units: readonly (readonly string[])[];
}

interface CursorEchoLabOptions {
  readonly scope?: "isolated-lab" | "product";
  readonly profileId?: string;
  readonly platform?: string;
  readonly role?: string;
  readonly experimentEnabled?: boolean;
  readonly localSelection?: boolean;
}

export const CURSOR_ECHO_DECISION = {
  module: MODULE_ID,
  status: "rejected",
  evidence: "synthetic-only",
  humanPerception: "not-tested",
  reason: "Prediction increased peak error during reversal and stop in the delayed trace.",
  adoptionChecks: {
    status: "skipped",
    reason: "The synthetic reversal and stop regressions reject adoption.",
  },
} as const;

export function canDisplayCursorEcho(
  catalog: { readonly candidates: readonly CursorCandidate[] },
  matrix: { readonly cells: readonly ProfileCell[] },
  options: CursorEchoLabOptions = {},
): boolean {
  const { scope, profileId, platform, role, experimentEnabled, localSelection } = options;
  if (scope !== "isolated-lab" || role !== LOCAL_ROLE || !platform || !profileId ||
      experimentEnabled !== true || localSelection !== true) {
    return false;
  }

  const candidates = catalog.candidates.filter((entry) => entry.module.id === MODULE_ID);
  if (candidates.length !== 1) return false;
  const [candidate] = candidates;
  const manifest = candidate.module;
  if (candidate.github !== 131 || candidate.status !== "candidate" || candidate.tier !== "free" ||
      manifest.kind !== "Optional" || manifest.entitlement !== null || manifest.default_enabled !== false ||
      !manifest.roles.includes(role) || !manifest.platforms.local.includes(platform)) {
    return false;
  }

  const owners = manifest.depends_on.filter((dependency) =>
    dependency.for_role === role && dependency.build_when?.for_role === role &&
    dependency.build_when.platforms.includes(platform) &&
    (dependency.build_when.roles.length === 0 || dependency.build_when.roles.includes(role)),
  );
  if (owners.length !== 1) return false;
  const [owner] = owners;
  const profiles = matrix.cells.filter((cell) => cell.id === profileId);
  return owner.target_role === LOCAL_ROLE && owner.runtime_when === null &&
    profiles.length === 1 && profiles[0].platforms.includes(platform) &&
    profiles[0].expected_units.some(([module, unitRole]) =>
      module === owner.module && unitRole === owner.target_role,
    );
}
