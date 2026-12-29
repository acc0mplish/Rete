export interface PolicyFreshnessScope {
  readonly scopeRevision: string;
  readonly organizationId: string;
  readonly deviceId: string;
  readonly generation: number | null;
}

const actions = ["allow", "deny", "approval_required", "read_only", "time_limited"] as const;
export type FreshnessAction = typeof actions[number];

export interface PolicyFreshnessProjection extends PolicyFreshnessScope {
  readonly issued: {
    readonly version: number;
    readonly module: string;
    readonly action: FreshnessAction;
    readonly issuedAt: number;
    readonly expiresAt: number;
  } | null;
  readonly applied: {
    readonly action: FreshnessAction;
    readonly receivedAt: string;
    readonly revocationSyncedAt: number | null;
  } | null;
  readonly expiry: "missing" | "current" | "retained" | "stale";
  readonly revocation: "missing" | "current" | "stale";
  readonly risk: "policy_denied" | null;
}

const risky = ["terminal", "files.manager", "net.port-forward", "automation.mcp", "media.mic"];
const modules = [...risky, "clipboard.text-image", "session.view-only"];
const validTime = (value: number) => Number.isSafeInteger(value) && value > 0 && value < 8.64e15;
const validReceipt = (value: string) => typeof value === "string" && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export function visiblePolicyFreshness(
  projection: PolicyFreshnessProjection | null | undefined,
  scope: PolicyFreshnessScope,
  lastReportAt: string | null,
): PolicyFreshnessProjection | null {
  if (!projection || !/^[a-f0-9]{64}$/.test(scope.scopeRevision) ||
      !scope.organizationId || !scope.deviceId ||
      (scope.generation !== null && (!Number.isSafeInteger(scope.generation) || scope.generation < 1)) ||
      projection.scopeRevision !== scope.scopeRevision || projection.organizationId !== scope.organizationId ||
      projection.deviceId !== scope.deviceId || projection.generation !== scope.generation) return null;

  const { issued, applied, expiry, revocation, risk } = projection;
  if (issued === null) {
    return applied === null && expiry === "missing" && revocation === "missing" && risk === null ? projection : null;
  }
  if (!issued || scope.generation === null || !modules.includes(issued.module) ||
      !Number.isSafeInteger(issued.version) || issued.version < 1 || !actions.includes(issued.action) ||
      !validTime(issued.issuedAt) || !validTime(issued.expiresAt) || issued.issuedAt >= issued.expiresAt ||
      !["current", "retained", "stale"].includes(expiry)) return null;
  if (applied !== null && (!applied || !actions.includes(applied.action) ||
      applied.receivedAt !== lastReportAt || !validReceipt(applied.receivedAt) ||
      Date.parse(applied.receivedAt) < issued.issuedAt ||
      (applied.revocationSyncedAt !== null && (!validTime(applied.revocationSyncedAt) ||
        applied.revocationSyncedAt > Date.parse(applied.receivedAt))))) return null;
  if (applied?.revocationSyncedAt == null ? revocation !== "missing" :
      revocation !== "current" && revocation !== "stale") return null;

  const expectedRisk = (expiry === "stale" || revocation === "stale") &&
    (applied?.action ?? issued.action) === "allow" && risky.includes(issued.module) ? "policy_denied" : null;
  return risk === expectedRisk ? projection : null;
}
