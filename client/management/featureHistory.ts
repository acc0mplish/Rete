import type { DeviceRecord, ReportedFeatureStatus } from "../src/components/management/contracts.ts";

const MAX_REPORTS = 20;
const REPORTED_STATUSES: ReadonlySet<unknown> = new Set<ReportedFeatureStatus>([
  "available", "not-included", "policy-blocked", "permission-required", "not-applicable",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEarlierSequence(sequence: unknown, previous: number): sequence is number {
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0 && sequence < previous;
}

function validModules(modules: unknown): boolean {
  if (!isRecord(modules)) return false;
  const entries = Object.entries(modules);
  return entries.length > 0 && entries.every(([id, status]) =>
    (id === "terminal" || id === "clipboard.text-image" || id === "core.host") &&
    REPORTED_STATUSES.has(status) && (status !== "not-applicable" || id === "core.host"));
}

export function validDetailFeatureHistory(device: DeviceRecord): boolean {
  if (!Object.hasOwn(device, "featureHistory")) return true;
  const { featureHistory, recentReports } = device;
  if (!Array.isArray(featureHistory) || featureHistory.length < 1 || featureHistory.length > MAX_REPORTS ||
      !Array.isArray(recentReports) || recentReports.length > MAX_REPORTS) return false;

  const reportSequences = new Set<number>();
  let previous = Infinity;
  for (const report of recentReports) {
    if (!isRecord(report) || !isEarlierSequence(report.sequence, previous)) return false;
    reportSequences.add(report.sequence);
    previous = report.sequence;
  }

  previous = Infinity;
  for (const entry of featureHistory) {
    if (!isRecord(entry) || Object.keys(entry).length !== 2 ||
        !Object.hasOwn(entry, "sequence") || !Object.hasOwn(entry, "modules") ||
        !isEarlierSequence(entry.sequence, previous) || !reportSequences.has(entry.sequence) ||
        !validModules(entry.modules)) return false;
    previous = entry.sequence;
  }
  return true;
}
