import { softwareQuery } from "./softwareInventory.ts";

export interface PatchSelection {
  readonly organizationId: string;
  readonly scopeRevision: string;
  readonly approvalRevision: string;
  readonly deviceId: string;
  readonly productId: string;
}

const selectionKeys = ["organizationId", "scopeRevision", "approvalRevision", "deviceId", "productId"] as const;
const resultKeys = [
  ...selectionKeys, "status", "reason", "version", "observedAt", "failure", "recheck", "reboot", "activity",
] as const;

export const unknownPatchReasons = [
  "not-allowed", "baseline-unapproved", "not-reported", "invalid-report", "generation-mismatch", "stale-report",
] as const;

type UnknownReason = typeof unknownPatchReasons[number];
type PatchFailure = "verification-failed" | "report-check-failed";

export type PatchPostureResult = PatchSelection & {
  readonly failure: PatchFailure | null;
  readonly recheck: "required" | "none" | "unknown";
  readonly reboot: "deferred" | "none" | "unknown";
  readonly activity: "active" | "idle" | "unknown";
} & (
  | { readonly status: "unknown"; readonly reason: UnknownReason; readonly version: null; readonly observedAt: null }
  | { readonly status: "compliant"; readonly reason: "approved-version"; readonly version: string;
      readonly observedAt: number }
  | { readonly status: "noncompliant"; readonly reason: "version-not-approved"; readonly version: string;
      readonly observedAt: number }
);

// Check the expected session locally. Only the selection belongs in the wire query.
export type ReadPatchPosture = (
  selection: PatchSelection, signal: AbortSignal, expectedSessionKey: string,
) => Promise<unknown>;

export function patchSelectionKey(selection: PatchSelection): string {
  return JSON.stringify(selectionKeys.map(key => selection[key]));
}

function hasResultKeys(value: unknown): value is Record<typeof resultKeys[number], unknown> {
  return !!value && typeof value === "object" &&
    Reflect.ownKeys(value).length === resultKeys.length &&
    resultKeys.every(key => Object.hasOwn(value, key));
}

export function parsePatchPosture(value: unknown, selection: PatchSelection): PatchPostureResult | null {
  if (!hasResultKeys(value)) return null;
  const { organizationId, scopeRevision, approvalRevision, deviceId, productId } = selection;
  const boundSelection = { organizationId, scopeRevision, approvalRevision, deviceId, productId };
  if (!selectionKeys.every(key => value[key] === boundSelection[key])) return null;

  const { status, reason, version, observedAt, failure, recheck, reboot, activity } = value;
  if (status === "unknown") {
    const unknownReason = unknownPatchReasons.find(candidate => candidate === reason);
    if (unknownReason === undefined || version !== null || observedAt !== null ||
        failure !== null || recheck !== "unknown" || reboot !== "unknown" || activity !== "unknown") return null;
    return { ...boundSelection, status, reason: unknownReason, version, observedAt, failure, recheck, reboot, activity };
  }

  if (typeof version !== "string" || version === "" || !softwareQuery(productId, version) ||
      typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt < 0 ||
      !Number.isFinite(new Date(observedAt).getTime()) ||
      (failure !== null && failure !== "verification-failed" && failure !== "report-check-failed") ||
      (recheck !== "required" && recheck !== "none" && recheck !== "unknown") ||
      (reboot !== "deferred" && reboot !== "none" && reboot !== "unknown") ||
      (activity !== "active" && activity !== "idle" && activity !== "unknown") ||
      (recheck === "unknown" && (failure !== null || reboot !== "unknown" || activity !== "unknown")) ||
      (recheck !== "unknown" && reboot === "unknown")) return null;

  const evidence = {
    ...boundSelection, version, observedAt, failure, recheck, reboot, activity,
  } satisfies Omit<PatchPostureResult, "status" | "reason">;
  if (status === "compliant" && reason === "approved-version") return { ...evidence, status, reason };
  if (status === "noncompliant" && reason === "version-not-approved") return { ...evidence, status, reason };
  return null;
}
