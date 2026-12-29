import type { DeviceRecord, ManagementSession } from "../src/components/management/contracts.ts";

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


export type DetailFreshness = PolicyFreshnessProjection & {
  readonly siteId: string;
  readonly groupId: string | null;
  readonly reportSequence: number | null;
};

const projectionKeys = ["scopeRevision", "organizationId", "deviceId", "generation", "siteId", "groupId",
  "reportSequence", "issued", "applied", "expiry", "revocation", "risk"];
const issuedKeys = ["version", "module", "action", "issuedAt", "expiresAt"];
const appliedKeys = ["action", "receivedAt", "revocationSyncedAt"];

function exactRecord(value: unknown, keys: readonly string[]) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function latestSequence(device: DeviceRecord) {
  if (!Array.isArray(device.recentReports)) return undefined;
  const latest = device.recentReports[0];
  if (!latest && device.recentReports.length === 0 && device.lastReportAt === null) return null;
  if (!latest || !validReceipt(latest.receivedAt) || latest.receivedAt !== device.lastReportAt) return undefined;
  let previous = Infinity;
  for (const row of device.recentReports) {
    if (!row || !Number.isSafeInteger(row.sequence) || row.sequence <= 0 || row.sequence >= previous) return undefined;
    previous = row.sequence;
  }
  return latest.sequence;
}

export function detailPolicyFreshness(device: DeviceRecord) {
  const projection = device.policyFreshness;
  if (!projection || !device.policyEvidence || projection.siteId !== device.site?.id ||
      projection.groupId !== (device.group?.id ?? null) || projection.reportSequence !== latestSequence(device) ||
      (projection.applied !== null && (device.reportState !== "normal" || device.reportSuspended !== undefined ||
        device.reportControl?.suspended === true || device.collectionOutage !== null))) return undefined;
  const scope = { scopeRevision: projection.scopeRevision, organizationId: projection.organizationId,
    deviceId: device.id, generation: device.enrollment?.generation ?? null };
  return { projection, scope, lastReportAt: device.lastReportAt };
}

export function createDetailFreshnessSession() {
  let pending: object | null = null;
  let confirmed: { revision: string; scopeRevision: string; organizationId: string; principalId: string;
    deadline: number } | undefined;
  let login: string | undefined;
  const bindings = new Map<string, { generation: number; siteId: string; groupId: string | null;
    sequence: number; version: number }>();
  return {
    begin() { return (pending = {}); },
    confirm(ticket: object, account?: ManagementSession, revision?: string, deadline = 0) {
      if (pending !== ticket) return;
      pending = null;
      if (account?.principal?.role !== "admin" || account.permissions?.organization !== true ||
          !account.organization?.id || !account.principal.id || !revision) {
        confirmed = undefined;
        return;
      }
      const { scopeRevision, organization: { id: organizationId }, principal: { id: principalId } } = account;
      if (login !== revision) bindings.clear();
      login = revision;
      confirmed = { revision, scopeRevision, organizationId, principalId, deadline };
    },
    capture(scopeRevision: string) {
      if (pending || !confirmed || confirmed.scopeRevision !== scopeRevision || confirmed.deadline <= performance.now()) {
        return undefined;
      }
      return confirmed;
    },
    parse(body: { scopeRevision: string; device: DeviceRecord; policyFreshness?: unknown },
      account: typeof confirmed, responseRevision: string | null, requested?: true) {
      const { policyFreshness: raw, device, scopeRevision } = body;
      if (!Object.hasOwn(body, "policyFreshness") && !Object.hasOwn(device, "policyFreshness") && !account) return body;
      const { policyFreshness: _discard, ...ordinary } = device;
      const result = { scopeRevision, device: ordinary };
      if (!account || account !== confirmed || pending || account.deadline <= performance.now() ||
          account.scopeRevision !== scopeRevision || account.revision !== responseRevision) return result;
      const generation = device.enrollment?.generation ?? null;
      if (generation !== null && (!Number.isSafeInteger(generation) || generation < 1)) return result;
      const key = JSON.stringify([account.organizationId, device.id]);
      const siteId = device.site?.id;
      const groupId = device.group?.id ?? null;
      if (!siteId || !device.id) return result;
      let binding = bindings.get(key);
      if (!binding || (generation ?? 0) > binding.generation) {
        binding = { generation: generation ?? 0, siteId, groupId, sequence: 0, version: 0 };
        bindings.set(key, binding);
      }
      if (binding.generation !== (generation ?? 0) || binding.siteId !== siteId || binding.groupId !== groupId) {
        return result;
      }
      const sequence = latestSequence(device);
      if (sequence === undefined || (sequence ?? 0) < binding.sequence) return result;
      binding.sequence = sequence ?? 0;
      if (!requested || !exactRecord(raw, projectionKeys) || !device.policyEvidence) return result;
      const projection = raw as DetailFreshness;
      const scope = { scopeRevision, organizationId: account.organizationId, deviceId: device.id, generation };
      if ((projection.issued !== null && !exactRecord(projection.issued, issuedKeys)) ||
          (projection.applied !== null && !exactRecord(projection.applied, appliedKeys)) ||
          projection.siteId !== device.site.id ||
          projection.groupId !== (device.group?.id ?? null) || projection.reportSequence !== sequence ||
          (projection.applied !== null && (sequence === null || device.reportState !== "normal" ||
            device.reportSuspended !== undefined || device.reportControl?.suspended === true ||
            device.collectionOutage !== null)) || !visiblePolicyFreshness(projection, scope, device.lastReportAt)) {
        return result;
      }
      const version = projection.issued?.version ?? 0;
      if (version < binding.version) return result;
      binding.version = version;
      return { scopeRevision, device: { ...ordinary, policyFreshness: projection } };
    },
  };
}
