import { validTimestamp } from "../../../management/groupHealth.ts";
import type { DesktopBuild, DeviceRecord, FeatureId, RecentReport, ReportedFeatureStatus } from "./contracts.ts";

export type ComparisonReason = "missing" | "gap" | "clock" | "changed";
type ComparisonRow = {
  id: FeatureId;
  roles: readonly string[] | null;
  status: ReportedFeatureStatus | null;
  mismatch: boolean;
};

const FEATURES = ["terminal", "clipboard.text-image", "core.host"] as const;
const FULL_ROLES = {
  terminal: ["Host", "Controller"],
  "clipboard.text-image": ["Host", "Controller"],
  "core.host": ["Host"],
} as const;

// These M2 profile_matrix.json projections are shared by Windows, macOS and Linux.
const ROLES = {
  full: FULL_ROLES,
  controller: { terminal: ["Controller"], "clipboard.text-image": ["Controller"], "core.host": [] },
  agent: { terminal: ["Agent"], "clipboard.text-image": [], "core.host": ["Agent"] },
  "test-no-terminal": { ...FULL_ROLES, terminal: [] },
  "test-no-mic": FULL_ROLES,
} as const satisfies Record<string, Readonly<Record<FeatureId, readonly string[]>>>;

function cellProfile(build: Omit<DesktopBuild, "receivedAt">): keyof typeof ROLES | null {
  const { profile, terminalExcluded, microphoneExcluded } = build;
  if (!terminalExcluded && !microphoneExcluded) return profile;
  if (profile !== "full" || (terminalExcluded && microphoneExcluded)) return null;
  return terminalExcluded ? "test-no-terminal" : "test-no-mic";
}

export function comparisonReason(latest: RecentReport, previous: RecentReport | undefined): ComparisonReason | null {
  if (!previous) return "missing";
  if (latest.sequence - previous.sequence !== 1) return "gap";
  if (!validTimestamp(latest.receivedAt) || !validTimestamp(previous.receivedAt) ||
      previous.receivedAt > latest.receivedAt) return "clock";
  if (latest.os !== previous.os || latest.version !== previous.version) return "changed";
  return null;
}

export function compareBuildRoles(
  build: Omit<DesktopBuild, "receivedAt">,
  modules?: Readonly<Partial<Record<FeatureId, ReportedFeatureStatus>>>,
): { cell: string | null; rows: readonly ComparisonRow[] } {
  const profile = cellProfile(build);
  return {
    cell: profile === null ? null : `${profile}-${build.os}`,
    rows: FEATURES.map(id => {
      const roles = profile === null ? null : ROLES[profile][id];
      const status = modules?.[id] ?? null;
      const mismatch = roles !== null &&
        (roles.length === 0 ? status === "available" : status === "not-included");
      return { id, roles, status, mismatch };
    }),
  };
}

export function compareBuild(device: DeviceRecord): {
  cell: string | null;
  previous: RecentReport | null;
  reason: ComparisonReason | null;
  rows: readonly ComparisonRow[];
} | null {
  const { desktopBuild, enrollment, recentReports, featureHistory } = device;
  const latest = recentReports?.[0];
  if (!desktopBuild || !enrollment || !latest) return null;

  const candidate = recentReports?.[1];
  const history = candidate && featureHistory?.find(entry => entry.sequence === candidate.sequence);
  const reason = comparisonReason(latest, candidate) ?? (history ? null : "missing");
  return {
    ...compareBuildRoles(desktopBuild, reason === null ? history?.modules : undefined),
    previous: reason === null ? candidate ?? null : null,
    reason,
  };
}
