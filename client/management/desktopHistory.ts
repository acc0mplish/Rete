import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { validVersion } from "./desktopBuild.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";

const ENTRY_FIELDS = ["sequence", "build"];
const REPORT_FIELDS = ["sequence", "os", "version", "receivedAt"];
const BUILD_FIELDS = [
  "schemaVersion", "version", "os", "profile", "terminalExcluded", "microphoneExcluded",
] as const;

export function validDesktopHistory(device: DeviceRecord, requested?: boolean): boolean {
  if (!Object.hasOwn(device, "desktopHistory")) return true;
  const { desktopHistory, recentReports, desktopBuild, featureHistory } = device;
  if (requested !== true || !Array.isArray(desktopHistory) || !Array.isArray(recentReports) ||
      desktopHistory.length !== recentReports.length || desktopHistory.length > 20) return false;

  let previous = Infinity;
  for (const [index, entry] of desktopHistory.entries()) {
    const report = recentReports[index];
    if (!exactRecord(entry, ENTRY_FIELDS) || !exactRecord(report, REPORT_FIELDS)) return false;
    const { sequence, os, version, receivedAt } = report;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0 ||
        sequence >= previous || sequence !== entry.sequence ||
        (os !== "macos" && os !== "windows" && os !== "linux") ||
        !validVersion(version) || !validTimestamp(receivedAt)) return false;
    previous = sequence;

    const { build } = entry;
    if (build === null) continue;
    if (!exactRecord(build, BUILD_FIELDS) || build.schemaVersion !== 1 ||
        build.os !== os || build.version !== version ||
        (build.profile !== "full" && build.profile !== "controller" && build.profile !== "agent") ||
        typeof build.terminalExcluded !== "boolean" || typeof build.microphoneExcluded !== "boolean" ||
        featureHistory?.some(feature => feature.sequence === sequence)) return false;

    if (index === 0 && (!desktopBuild || desktopBuild.receivedAt !== receivedAt ||
        !BUILD_FIELDS.every(field => desktopBuild[field] === build[field]))) return false;
  }

  const latest = recentReports[0];
  return latest === undefined ? device.lastReportAt === null :
    latest.receivedAt === device.lastReportAt && latest.os === device.os && latest.version === device.version;
}
