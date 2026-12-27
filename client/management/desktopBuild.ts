import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";

const REPORT_FIELDS = ["sequence", "os", "version", "receivedAt"];
const BUILD_FIELDS = [
  "schemaVersion", "version", "os", "profile", "terminalExcluded", "microphoneExcluded", "receivedAt",
];
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function validVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  const match = VERSION.exec(value);
  return match !== null && !match[1]?.split(".").some(part => /^0[0-9]+$/.test(part));
}

export function validDetailDesktopBuild(device: DeviceRecord): boolean {
  if (!Object.hasOwn(device, "desktopBuild")) return true;
  const build: unknown = device.desktopBuild;
  if (!exactRecord(build, BUILD_FIELDS)) return false;
  const { schemaVersion, version, os, profile, terminalExcluded, microphoneExcluded, receivedAt } = build;
  const { recentReports } = device;
  if (!Array.isArray(recentReports) || recentReports.length < 1 || recentReports.length > 20) return false;
  let previous = Infinity;
  for (const report of recentReports) {
    if (!exactRecord(report, REPORT_FIELDS)) return false;
    const { sequence, os, version, receivedAt } = report;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0 || sequence >= previous ||
        (os !== "macos" && os !== "windows" && os !== "linux") ||
        !validVersion(version) || !validTimestamp(receivedAt)) return false;
    previous = sequence;
  }
  const latest = recentReports[0];
  if (latest.os !== os || latest.version !== version || latest.receivedAt !== receivedAt) return false;
  if (Object.hasOwn(device, "featureHistory")) {
    if (!Array.isArray(device.featureHistory) ||
        !device.featureHistory.every(entry => entry.sequence < latest.sequence)) return false;
  }
  return schemaVersion === 1 && version === device.version && os === device.os &&
    (profile === "full" || profile === "controller" || profile === "agent") &&
    typeof terminalExcluded === "boolean" && typeof microphoneExcluded === "boolean" &&
    receivedAt === device.lastReportAt &&
    device.profile?.kind === "missing" && Array.isArray(device.capabilities) && device.capabilities.length === 0 &&
    !Object.hasOwn(device, "frontendBuild");
}
