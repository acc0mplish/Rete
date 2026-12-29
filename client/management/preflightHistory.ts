import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { copyPreflight } from "../src/components/management/preflightCompare.ts";
import { validVersion } from "./desktopBuild.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";

const ENTRY_FIELDS = ["sequence", "preflight"];
const REPORT_FIELDS = ["sequence", "os", "version", "receivedAt"];

export function validPreflightHistory(device: DeviceRecord, requested?: boolean): boolean {
  if (!Object.hasOwn(device, "preflightHistory")) {
    const { preflight, os } = device;
    return !preflight || typeof preflight !== "object" || !Object.hasOwn(preflight, "capturePath") ||
      copyPreflight(os, preflight) !== null;
  }
  const { preflightHistory, recentReports, lastReportAt } = device;
  if (requested !== true || !Array.isArray(preflightHistory) || !Array.isArray(recentReports) ||
      preflightHistory.length !== recentReports.length || preflightHistory.length > 20) return false;

  const current = copyPreflight(device.os, device.preflight);
  if (Object.hasOwn(device, "preflight") && (!current || current.receivedAt !== lastReportAt)) return false;

  let previous = Infinity;
  for (const [index, entry] of preflightHistory.entries()) {
    const report = recentReports[index];
    if (!exactRecord(entry, ENTRY_FIELDS) || !exactRecord(report, REPORT_FIELDS)) return false;
    const { sequence, os, version, receivedAt } = report;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0 ||
        sequence >= previous || sequence !== entry.sequence ||
        (os !== "macos" && os !== "windows" && os !== "linux") ||
        !validVersion(version) || !validTimestamp(receivedAt)) return false;
    previous = sequence;

    if (entry.preflight === null) {
      if (index === 0 && current && Object.hasOwn(current, "capturePath")) return false;
      continue;
    }
    const preflight = copyPreflight(os, entry.preflight);
    if (!preflight || preflight.receivedAt !== receivedAt) return false;
    if (index === 0 && (!current || JSON.stringify(preflight) !== JSON.stringify(current))) return false;
  }

  const latest = recentReports[0];
  return latest === undefined ? lastReportAt === null :
    latest.receivedAt === lastReportAt && latest.os === device.os && latest.version === device.version;
}
