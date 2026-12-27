import { validBulkPreflightItem } from "../../../management/bulkPreflight.ts";
import { validVersion } from "../../../management/desktopBuild.ts";
import type { BulkPreflightItem } from "./contracts.ts";
import { checkReasons } from "./preflightTriage.ts";

export type RolloutReason =
  | "suspended" | "outage" | "never" | "stale" | "missing" | "insufficient" | "unknown"
  | "platform" | "architecture" | "target" | "met" | "source" | "evidence";

export function rolloutReason(item: BulkPreflightItem): RolloutReason | null {
  const { id, generation, os, status, preflight, versionEvidence } = item;
  if (status !== "enough") return status;

  // Page validation checks freshness. Here, validate the report shape and defer
  // architecture classification until after platform checks.
  if (!preflight || !validBulkPreflightItem(
    { id, generation, os, status, preflight: { ...preflight, arch: "other" } },
    Date.parse(preflight.receivedAt),
  )) return "evidence";

  if (checkReasons(item).length > 0) return "platform";
  if (preflight.arch !== "x64" && preflight.arch !== "arm64") return "architecture";

  if (!versionEvidence || versionEvidence.source === "unreported" ||
      versionEvidence.receivedAt !== preflight.receivedAt ||
      !validVersion(versionEvidence.version)) return "evidence";

  if (versionEvidence.state === "unconfigured" && versionEvidence.target === null) return "target";
  if (!validVersion(versionEvidence.target)) return "evidence";
  if (versionEvidence.state === "met") return "met";
  if (versionEvidence.state !== "below") return "evidence";
  return versionEvidence.source === "desktop" ? null : "source";
}
