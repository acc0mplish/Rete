import { exactRecord, validTimestamp } from "../../../management/groupHealth.ts";
import type { DeviceRecord, PolicyAction, PolicyModule, ReportedFeatureStatus } from "./contracts.ts";

const MODULES = ["terminal", "clipboard.text-image"] as const satisfies readonly PolicyModule[];
const MAX_REPORTS = 20;

export interface PolicyFeatureRow {
  readonly sequence: number;
  readonly receivedAt: string;
  readonly module: PolicyModule;
  readonly status: ReportedFeatureStatus | null;
  readonly effective: PolicyAction | null;
  readonly version: number | null;
  readonly kind: "review" | "missing" | "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function policyFeatureRows(device: DeviceRecord): readonly PolicyFeatureRow[] {
  const { policyEvidence, policyHistory, featureHistory, recentReports, lastReportAt } = device;
  if (!policyEvidence || !policyHistory || !featureHistory || !recentReports ||
      !Array.isArray(device.policyHistory) || !Array.isArray(device.featureHistory) ||
      !Array.isArray(device.recentReports) || device.reportState !== "normal" ||
      device.reportSuspended !== undefined || device.reportControl?.suspended === true ||
      device.collectionOutage !== null || recentReports.length > MAX_REPORTS ||
      policyHistory.length !== recentReports.length || featureHistory.length > recentReports.length ||
      recentReports[0]?.receivedAt !== lastReportAt) return [];

  const reportsBySequence = new Set<number>();
  let previous = Infinity;
  for (const report of recentReports) {
    if (!report || !isPositiveSafeInteger(report.sequence) || report.sequence >= previous ||
        !validTimestamp(report.receivedAt)) return [];
    reportsBySequence.add(report.sequence);
    previous = report.sequence;
  }

  const featuresBySequence = new Map<number, (typeof featureHistory)[number]["modules"]>();
  previous = Infinity;
  for (const entry of featureHistory) {
    if (!entry || !reportsBySequence.has(entry.sequence) || entry.sequence >= previous ||
        !isRecord(entry.modules)) return [];
    featuresBySequence.set(entry.sequence, entry.modules);
    previous = entry.sequence;
  }

  const rows: PolicyFeatureRow[] = [];
  for (const [index, report] of recentReports.entries()) {
    const policy = policyHistory[index];
    if (!policy || policy.sequence !== report.sequence) return [];
    const { observation } = policy;
    if (observation !== null && !isRecord(observation)) return [];

    const features = featuresBySequence.get(report.sequence);
    for (const module of MODULES) {
      const status = features?.[module];
      if (status !== undefined && status !== "available" && status !== "not-included" &&
          status !== "policy-blocked" && status !== "permission-required") return [];

      const observed = observation?.[module];
      if (observed !== undefined && (
        !exactRecord(observed, ["version", "local", "effective"]) ||
        !isPositiveSafeInteger(observed.version) ||
        (observed.local !== "allow" && observed.local !== "deny") ||
        (observed.effective !== "deny" && (observed.local !== "allow" ||
          (observed.effective !== "allow" && observed.effective !== "approval_required")))
      )) return [];

      const effective = observed?.effective ?? null;
      let kind: PolicyFeatureRow["kind"] = "other";
      if (status === undefined || effective === null) {
        kind = "missing";
      } else if ((status === "available" && effective === "deny") ||
                 (status === "policy-blocked" && effective === "allow")) {
        kind = "review";
      }

      rows.push({
        sequence: report.sequence,
        receivedAt: report.receivedAt,
        module,
        status: status ?? null,
        effective,
        version: observed?.version ?? null,
        kind,
      });
    }
  }
  return rows;
}
