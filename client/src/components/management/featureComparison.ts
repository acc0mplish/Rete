import { compareBuildRoles, comparisonReason, type ComparisonReason } from "./buildComparison.ts";
import type { DeviceRecord, FeatureHistoryEntry, RecentReport } from "./contracts.ts";

type FeatureComparison = ReturnType<typeof compareBuildRoles> & {
  reason: ComparisonReason | "profile" | "inconsistent" | null;
  previous: RecentReport | null;
  previousProfile: string | null;
  currentProfile: string;
};

function matchesCapabilities(
  modules: FeatureHistoryEntry["modules"],
  capabilities: DeviceRecord["capabilities"],
  profile: string,
  receivedAt: string,
): boolean {
  const entries = Object.entries(modules);
  if (entries.length === 0 || entries.length !== capabilities.length) return false;

  return entries.every(([id, status]) => {
    if (id !== "terminal" && id !== "clipboard.text-image" && id !== "core.host") return false;
    if (id === "core.host" && profile === "controller") {
      if (status !== "not-applicable") return false;
    } else if (status !== "available" && status !== "not-included" &&
        status !== "policy-blocked" && status !== "permission-required") {
      return false;
    }
    const capability = capabilities.find(entry => entry.id === id);
    return capability?.reportedStatus === status &&
      capability.available.kind === "observed" &&
      capability.available.value === (status === "available") &&
      capability.available.observedAt === receivedAt;
  });
}

export function compareFeatures(device: DeviceRecord): FeatureComparison | null {
  const { desktopBuild, frontendBuild, enrollment, desktopHistory, recentReports, featureHistory, profile } = device;
  const latest = recentReports?.[0];
  if (desktopBuild || frontendBuild || !enrollment || !desktopHistory || !latest || profile.kind !== "observed") {
    return null;
  }
  const current = featureHistory?.find(entry => entry.sequence === latest.sequence);
  if (!current) return null;

  const currentProfile = profile.value;
  const unavailable = { cell: null, previous: null, previousProfile: null, currentProfile, rows: [] } as const;
  const latestDesktop = desktopHistory[0];
  if ((currentProfile !== "full" && currentProfile !== "controller" && currentProfile !== "agent") ||
      latestDesktop?.sequence !== latest.sequence || latestDesktop.build !== null ||
      profile.observedAt !== latest.receivedAt || device.lastReportAt !== latest.receivedAt ||
      device.os !== latest.os || device.version !== latest.version ||
      !matchesCapabilities(current.modules, device.capabilities, currentProfile, latest.receivedAt)) {
    return { ...unavailable, reason: "inconsistent" };
  }

  const previous = recentReports?.[1];
  const reason = comparisonReason(latest, previous);
  if (reason !== null || !previous) return { ...unavailable, reason: reason ?? "missing" };
  const previousDesktop = desktopHistory[1];
  if (previousDesktop?.sequence !== previous.sequence || !previousDesktop.build) {
    return { ...unavailable, reason: "missing" };
  }
  const build = previousDesktop.build;
  if (build.os !== previous.os || build.version !== previous.version) {
    return { ...unavailable, reason: "changed" };
  }
  const previousProfile = build.profile;
  if (previousProfile !== currentProfile) {
    return { ...unavailable, reason: "profile", previous, previousProfile };
  }
  return { ...compareBuildRoles(build, current.modules), reason: null, previous, previousProfile, currentProfile };
}
