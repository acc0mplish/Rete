import type { DeviceRecord } from "../src/components/management/contracts.ts";

const MODULES = ["terminal", "clipboard.text-image"] as const;
const ENTRY_KEYS = ["version", "local", "effective", "receivedAt"] as const;

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validEntry(value: unknown, device: DeviceRecord): boolean {
  if (value === null) return true;
  if (!hasExactKeys(value, ENTRY_KEYS)) return false;
  const { version, local, effective, receivedAt } = value;
  if (device.reportState !== "normal" || device.reportSuspended !== undefined ||
      device.reportControl?.suspended === true || device.collectionOutage !== null ||
      typeof receivedAt !== "string" || receivedAt.length !== 24 || receivedAt !== device.lastReportAt) return false;
  const timestamp = Date.parse(receivedAt);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === receivedAt &&
    typeof version === "number" && Number.isSafeInteger(version) && version > 0 &&
    (local === "allow" || local === "deny") &&
    (effective === "deny" || local === "allow" && (effective === "allow" || effective === "approval_required"));
}

export function validPolicyEvidence(device: DeviceRecord, includePolicy?: true): boolean {
  if (!Object.hasOwn(device, "policyEvidence")) return true;
  const evidence: unknown = device.policyEvidence;
  return includePolicy === true && hasExactKeys(evidence, MODULES) &&
    MODULES.every(module => validEntry(evidence[module], device));
}
