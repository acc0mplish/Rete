import type { InventoryError, ScopeRevision } from "../src/components/management/contracts.ts";
import { parsePatchPosture } from "./patchPosture.ts";
import { currentSoftwareDetail, softwareQuery } from "./softwareInventory.ts";
import type { SoftwareInventoryReader, SoftwareRow, SoftwareSnapshot } from "./softwareInventory.ts";

export const fixtureScopeRevision = 1;
export const fixtureProduct = "fixture-editor";
export const fixtureDevice = "fixture-device";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fixtureId(value: unknown): value is string {
  return typeof value === "string" && softwareQuery(value, "1") !== null;
}

function row(value: unknown): value is SoftwareRow & Record<string, unknown> {
  return record(value) && fixtureId(value.deviceId) &&
    (value.status === "reported" || value.status === "unreported" || value.status === "rejected");
}

function snapshot(value: unknown, deviceId: string): value is SoftwareSnapshot {
  return record(value) && value.deviceId === deviceId &&
    typeof value.generation === "number" && Number.isSafeInteger(value.generation) && value.generation > 0 &&
    typeof value.observedAt === "number" && Number.isSafeInteger(value.observedAt) &&
    value.observedAt >= 0 && value.observedAt <= 8_640_000_000_000_000 &&
    ["windows", "macos", "linux"].some(os => os === value.os) &&
    ["x64", "arm64", "x86"].some(arch => arch === value.arch) &&
    ["under-4-gib", "4-to-8-gib", "8-to-16-gib", "16-to-32-gib", "32-plus-gib"]
      .some(band => band === value.memoryBand) &&
    Array.isArray(value.software) && value.software.length <= 64 &&
    value.software.every(item => record(item) && fixtureId(item.productId) &&
      typeof item.version === "string" && softwareQuery(item.productId, item.version) !== null) &&
    new Set(value.software.map(item => item.productId)).size === value.software.length;
}

export type SoftwarePreviewError = Extract<InventoryError, { status: 401 | 403 | 404 }> |
  { status: 409; code: "stale-session" };

type Invalidated = (error: SoftwarePreviewError) => void;

export function createSoftwarePreviewReader(scopeRevision: ScopeRevision, sessionRevision: string, invalidate: Invalidated) {
  let invalidated = false;
  async function post(path: string, body: object, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (invalidated || !scopeRevision.trim() || !/^[0-9a-f]{32}$/.test(sessionRevision)) {
      throw new Error("software-preview-unavailable");
    }
    const response = await fetch("/api/management/" + path, {
      method: "POST", credentials: "same-origin", mode: "same-origin", redirect: "error",
      cache: "no-store", signal, body: JSON.stringify(body),
      headers: { Accept: "application/json", "Content-Type": "application/json",
        "X-Rete-Scope-Revision": scopeRevision, "X-Rete-Session-Revision": sessionRevision },
    });
    signal.throwIfAborted();
    if (invalidated) throw new Error("software-preview-unavailable");
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const { status } = response;
      if (status === 401 || status === 403 || status === 404 || status === 409) {
        invalidated = true;
        if (status === 401) invalidate({ status, code: "unauthenticated" });
        else if (status === 403) invalidate({ status, code: "forbidden" });
        else if (status === 404) invalidate({ status, code: "not-found" });
        else invalidate({ status, code: "stale-session" });
      }
      throw new Error("software-preview-unavailable");
    }
    if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      void response.body?.cancel().catch(() => {});
      throw new Error("software-preview-unavailable");
    }
    const value: unknown = await response.json();
    signal.throwIfAborted();
    if (invalidated) throw new Error("software-preview-unavailable");
    return value;
  }

  const inventory: SoftwareInventoryReader = {
    async list(query, signal) {
      const value = await post("software-list", query, signal);
      if (!record(value) || value.scopeRevision !== fixtureScopeRevision ||
          !Array.isArray(value.items) || !value.items.every(row) ||
          new Set(value.items.map(item => item.deviceId)).size !== value.items.length) {
        throw new Error("invalid-software-list");
      }
      return { scopeRevision: fixtureScopeRevision, items: value.items };
    },
    async detail(deviceId, signal) {
      const value = await post("software-detail", { deviceId }, signal);
      if (!record(value) || value.scopeRevision !== fixtureScopeRevision) throw new Error("invalid-software-detail");
      if (value.row === null) return { scopeRevision: fixtureScopeRevision, row: null };
      const item = value.row;
      if (!row(item)) throw new Error("invalid-software-detail");
      const report = item.snapshot;
      if (report !== null && !snapshot(report, deviceId)) throw new Error("invalid-software-detail");
      const response = { scopeRevision: fixtureScopeRevision, row: { ...item, snapshot: report } };
      const selected = currentSoftwareDetail(response, fixtureScopeRevision, deviceId);
      if (!selected) throw new Error("invalid-software-detail");
      return { scopeRevision: fixtureScopeRevision, row: selected };
    },
  };

  return {
    inventory,
    async posture(deviceId: string, productId: string, signal: AbortSignal) {
      const value = await post("software-posture", { deviceId, productId }, signal);
      const result = parsePatchPosture(value, {
        organizationId: "fixture-org", scopeRevision: "fixture-scope", approvalRevision: "fixture-baseline",
        deviceId, productId,
      });
      if (!result) throw new Error("invalid-software-posture");
      return result;
    },
  };
}
