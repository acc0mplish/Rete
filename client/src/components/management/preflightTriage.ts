import type { BulkPreflightItem, BulkPreflightStatus } from "./contracts";

export type CheckReason = "evidence" | "space" | "windows" | "macos" | "linux" | "unknown";

export function checkReasons(item: BulkPreflightItem): CheckReason[] {
  const { preflight } = item;
  if (preflight === null) return ["evidence"];

  const reasons: CheckReason[] = [];
  if (preflight.space === "insufficient") reasons.push("space");

  let platformUnknown = false;
  if ("install" in preflight) {
    const { install, service, tray, session } = preflight;
    if (service === "stopped" || service === "missing" || tray === "stopped" || session === "signed-out") {
      reasons.push("windows");
    }
    platformUnknown = [install, service, tray, session].includes("unknown");
  } else if ("screen" in preflight) {
    const permissions = [preflight.screen, preflight.input];
    if (permissions.includes("denied") || permissions.includes("restart-required")) {
      reasons.push("macos");
    }
    platformUnknown = permissions.includes("unknown");
  } else if ("capture" in preflight) {
    const permissions = [preflight.capture, preflight.input];
    if (preflight.session === "headless" || permissions.includes("blocked") || permissions.includes("approval-required")) {
      reasons.push("linux");
    }
    platformUnknown = preflight.session === "unknown" || permissions.includes("unknown");
  }

  if (preflight.space === "unknown" || platformUnknown) reasons.push("unknown");
  return reasons;
}

function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function filterPreflight(
  items: readonly BulkPreflightItem[],
  status: "all" | BulkPreflightStatus,
  reason: "all" | CheckReason,
  query: string,
): readonly BulkPreflightItem[] {
  const search = asciiLowerCase(query.trim());
  return items.filter((item) => (
    (status === "all" || item.status === status)
    && (reason === "all" || checkReasons(item).includes(reason))
    && (search === "" || asciiLowerCase(item.id).includes(search))
  ));
}
