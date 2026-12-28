import type {
  BulkPreflightItem, BulkPreflightPage, BulkPreflightRequest, ScopeRevision,
} from "../src/components/management/contracts.ts";
import { validPreflightVersion } from "./preflightVersion.ts";

const macPermissions = ["granted", "denied", "restart-required", "unknown"];
const linuxCapabilities = ["available", "blocked", "approval-required", "unknown"];
const platformFields: Record<string, Record<string, readonly string[]>> = {
  windows: {
    install: ["system", "user", "unknown"],
    service: ["running", "stopped", "missing", "not-applicable", "unknown"],
    tray: ["running", "stopped", "unknown"],
    session: ["active", "signed-out", "unknown"],
  },
  macos: { screen: macPermissions, input: macPermissions },
  linux: {
    session: ["x11", "wayland", "headless", "unknown"],
    capture: linuxCapabilities,
    input: linuxCapabilities,
  },
};
const spaces = ["insufficient", "unknown", "enough"];
const unavailableStatuses = ["suspended", "outage", "never", "stale", "missing"];
const itemFields = ["id", "generation", "os", "status", "preflight"];
const versionItemFields = [...itemFields, "versionEvidence"];

function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function utcMillis(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value ? millis : NaN;
}

function validPreflight(os: string, status: string, value: unknown, asOf: number): boolean {
  if (!Object.hasOwn(platformFields, os)) return false;
  const fields = platformFields[os];
  if (!hasKeys(value, ["arch", "space", "requiredMiB", "receivedAt", ...Object.keys(fields)]) ||
      !["x64", "arm64", "other"].some(arch => arch === value.arch) || value.space !== status ||
      typeof value.requiredMiB !== "number" || !Number.isSafeInteger(value.requiredMiB) ||
      value.requiredMiB < 1 || value.requiredMiB > 1048576 ||
      !Object.entries(fields).every(([key, allowed]) => allowed.some(entry => entry === value[key]))) return false;

  const age = asOf - utcMillis(value.receivedAt);
  if (!(age >= 0 && age <= 180000)) return false;
  if (os === "windows") {
    if (value.install === "user") return value.service === "not-applicable";
    if (value.install === "system") return value.service !== "not-applicable";
    return value.service === "unknown";
  }
  if (os === "linux") {
    const capabilities = [value.capture, value.input];
    return (value.session === "wayland" || !capabilities.includes("approval-required")) &&
      (value.session !== "headless" || !capabilities.includes("available"));
  }
  return true;
}

function validTargetId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

export function validBulkPreflightRequest(value: unknown, maxTargets = 100): value is BulkPreflightRequest {
  if (!hasKeys(value, ["targets"]) || !Array.isArray(value.targets) ||
      value.targets.length < 1 || value.targets.length > maxTargets) return false;

  const seen = new Set<string>();
  for (const target of value.targets) {
    if (!hasKeys(target, ["id", "editVersion"]) ||
        !validTargetId(target.id) ||
        typeof target.editVersion !== "string" || !/^[0-9a-f]{64}$/.test(target.editVersion) ||
        seen.has(target.id)) return false;
    seen.add(target.id);
  }
  return true;
}

export function validBulkPreflightItem(item: unknown, asOf: number, includeVersionEvidence = false): item is BulkPreflightItem {
  if (!hasKeys(item, includeVersionEvidence ? versionItemFields : itemFields) ||
      !validTargetId(item.id) ||
      typeof item.generation !== "number" || !Number.isSafeInteger(item.generation) || item.generation < 1 ||
      typeof item.os !== "string" || (item.os !== "unknown" && !Object.hasOwn(platformFields, item.os)) ||
      typeof item.status !== "string") return false;

  const validPreflightState = spaces.includes(item.status)
    ? validPreflight(item.os, item.status, item.preflight, asOf)
    : unavailableStatuses.includes(item.status) && item.preflight === null &&
      (item.status !== "never" || item.os === "unknown") &&
      ((item.status !== "stale" && item.status !== "missing") || item.os !== "unknown");
  return validPreflightState && (!includeVersionEvidence ||
    validPreflightVersion(item.versionEvidence, item.os, item.status, item.preflight, asOf));
}

export function bulkPreflightIdentityMismatch(
  data: unknown, request: BulkPreflightRequest, scopeRevision: ScopeRevision,
): boolean {
  if (!hasKeys(data, ["scopeRevision", "asOf", "items"])) return false;
  const { scopeRevision: revision, items } = data;
  if (typeof revision === "string" && revision.trim() !== "" && revision !== scopeRevision) return true;
  return Array.isArray(items) && (items.length !== request.targets.length ||
    items.some((item, index) => validTargetId(item?.id) && item.id !== request.targets[index].id));
}

export function validBulkPreflightPage(
  data: unknown, request: BulkPreflightRequest, scopeRevision: ScopeRevision, includeVersionEvidence = false,
): data is BulkPreflightPage {
  if (!hasKeys(data, ["scopeRevision", "asOf", "items"]) || data.scopeRevision !== scopeRevision ||
      !Array.isArray(data.items) || data.items.length !== request.targets.length) return false;
  const asOf = utcMillis(data.asOf);
  if (!Number.isFinite(asOf)) return false;

  for (const [index, item] of data.items.entries()) {
    if (!validBulkPreflightItem(item, asOf, includeVersionEvidence) || item.id !== request.targets[index].id) return false;
  }
  return true;
}
