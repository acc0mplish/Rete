import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";

const MODULES = ["terminal", "clipboard.text-image"] as const;
const HISTORY_FIELDS = ["sequence", "observation"];
const OBSERVATION_FIELDS = ["version", "local", "effective"];

function validObservation(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([module, entry]) => {
    if (!MODULES.some(known => known === module) || !exactRecord(entry, OBSERVATION_FIELDS)) return false;
    const { version, local, effective } = entry;
    return typeof version === "number" && Number.isSafeInteger(version) && version > 0 &&
      (local === "allow" || local === "deny") &&
      (effective === "deny" || local === "allow" && (effective === "allow" || effective === "approval_required"));
  });
}

// The caller validates policyEvidence before checking its agreement with history.
export function validPolicyHistory(device: DeviceRecord, includePolicy?: true, includeHistory?: true): boolean {
  if (!Object.hasOwn(device, "policyHistory")) return true;
  const { policyHistory, policyEvidence, recentReports, lastReportAt } = device;
  if (includePolicy !== true || includeHistory !== true || !policyEvidence ||
      device.reportState !== "normal" || device.reportSuspended !== undefined ||
      device.reportControl?.suspended === true || device.collectionOutage !== null ||
      !validTimestamp(lastReportAt) || !Array.isArray(policyHistory) ||
      policyHistory.length < 1 || policyHistory.length > 20 ||
      !Array.isArray(recentReports) || recentReports.length !== policyHistory.length ||
      recentReports[0]?.receivedAt !== lastReportAt) return false;

  let previous = Infinity;
  for (const [index, entry] of policyHistory.entries()) {
    const report = recentReports[index];
    if (!exactRecord(entry, HISTORY_FIELDS) || !report || !validTimestamp(report.receivedAt) ||
        typeof entry.sequence !== "number" || !Number.isSafeInteger(entry.sequence) ||
        entry.sequence <= 0 || entry.sequence >= previous || entry.sequence !== report.sequence ||
        !validObservation(entry.observation)) return false;
    previous = entry.sequence;
  }

  // A null latest row can come from migration. Older observations never substitute for it.
  const latest = policyHistory[0].observation;
  return latest === null || MODULES.every(module => {
    const observed = latest[module];
    const evidence = policyEvidence[module];
    return observed === undefined ? evidence === null : evidence !== null &&
      observed.version === evidence.version && observed.local === evidence.local && observed.effective === evidence.effective;
  });
}
