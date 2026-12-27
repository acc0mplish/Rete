import type { BulkPreflightItem, DeviceOs } from "./contracts.ts";
import { rolloutReason } from "./rolloutCandidates.ts";

export type ReportOutcome = "met" | "below" | "waiting" | "unverified" | "changed";

export function rolloutReport(
  base: { generation: number; os: DeviceOs; arch: string; target: string; asOf: string },
  item: BulkPreflightItem,
): ReportOutcome {
  const { generation, os, preflight, versionEvidence } = item;
  if (generation !== base.generation || (os !== "unknown" && os !== base.os)) return "changed";

  const arch = preflight?.arch;
  if ((arch === "x64" || arch === "arm64") && arch !== base.arch) return "changed";
  if (versionEvidence && versionEvidence.source !== "unreported") {
    const { target, state } = versionEvidence;
    if (target !== null && target !== base.target) return "changed";
    if (os === base.os && target === null && state === "unconfigured") return "changed";
  }

  if (versionEvidence?.source !== "desktop" || !versionEvidence.receivedAt) return "unverified";
  const reason = rolloutReason(item);
  if (reason !== null && reason !== "met") return "unverified";

  if (versionEvidence.receivedAt <= base.asOf) return "waiting";
  return reason === "met" ? "met" : "below";
}
