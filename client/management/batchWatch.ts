import type {
  BatchWatchItem, BatchWatchPage, BatchWatchRequest, BatchWatchResult, LiveInventoryRequest, ScopeRevision,
} from "../src/components/management/contracts.ts";
import { validBulkPreflightRequest } from "./bulkPreflight.ts";
import { validAttempts, validReportWatchOperationId, validReportWatchRevision } from "./reportWatch.ts";

const PAGE_FIELDS = ["scopeRevision", "operationId", "startedAt", "snapshotHash", "items"];
const ATTEMPT_PAGE_FIELDS = [...PAGE_FIELDS, "asOf", "attempts"];
const ATTEMPT_ENTRY_FIELDS = ["id", "watchId", "attempts"];
const ITEM_FIELDS = ["id", "generation", "state", "watchId", "finishedAt", "sequence"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const INVALID = { ok: false, error: { status: 400, code: "invalid-watch-batch" } } as const;
const NOT_FOUND = { ok: false, error: { status: 404, code: "not-found" } } as const;
type ScopedRequest = LiveInventoryRequest & { readonly scopeRevision: ScopeRevision };

export function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validItem(item: unknown, startedAt: number): item is BatchWatchItem {
  if (!exactRecord(item, ITEM_FIELDS) || typeof item.id !== "string" || !ID.test(item.id) ||
      !positiveInteger(item.generation)) return false;
  if (item.state === "suspended" || item.state === "busy") {
    return item.watchId === null && item.finishedAt === null && item.sequence === null;
  }
  if (!validReportWatchOperationId(item.watchId)) return false;
  if (item.state === "waiting") return item.finishedAt === null && item.sequence === null;
  const finishedAt = timestamp(item.finishedAt);
  const expiresAt = startedAt + 900_000;
  if (item.state === "expired") return finishedAt === expiresAt && item.sequence === null;
  if (!(finishedAt >= startedAt && finishedAt < expiresAt)) return false;
  if (item.state === "received") return positiveInteger(item.sequence);
  return (item.state === "cancelled" || item.state === "interrupted") && item.sequence === null;
}

function validPage(
  data: unknown, operationId: string, scopeRevision: ScopeRevision, command: BatchWatchRequest | null,
  includeAttempts: boolean,
): data is BatchWatchPage {
  if (!exactRecord(data, includeAttempts ? ATTEMPT_PAGE_FIELDS : PAGE_FIELDS) || data.scopeRevision !== scopeRevision ||
      data.operationId !== operationId || !validReportWatchRevision(data.snapshotHash) ||
      !Array.isArray(data.items) || data.items.length < 1 || data.items.length > 100 ||
      (command !== null && data.items.length !== command.targets.length)) return false;
  const startedAtText = data.startedAt;
  if (typeof startedAtText !== "string") return false;
  const startedAt = timestamp(startedAtText);
  if (!Number.isFinite(startedAt)) return false;
  const entries = includeAttempts ? data.attempts : undefined;
  if (includeAttempts && (!Array.isArray(entries) || entries.length !== data.items.length ||
      !Number.isFinite(timestamp(data.asOf)))) return false;
  const expiresAt = includeAttempts ? new Date(startedAt + 900_000).toISOString() : "";
  const ids = new Set<string>();
  const watchIds = new Set<string>();
  for (const [index, item] of data.items.entries()) {
    if (!validItem(item, startedAt) || ids.has(item.id) ||
        (command !== null && item.id !== command.targets[index]?.id)) return false;
    ids.add(item.id);
    if (item.watchId !== null) {
      if (watchIds.has(item.watchId)) return false;
      watchIds.add(item.watchId);
    }
    if (Array.isArray(entries)) {
      const entry: unknown = entries[index];
      if (!exactRecord(entry, ATTEMPT_ENTRY_FIELDS) || entry.id !== item.id ||
          entry.watchId !== item.watchId) return false;
      const watch = item.state === "busy" || item.state === "suspended" ? null : {
        state: item.state, startedAt: startedAtText, expiresAt,
        finishedAt: item.finishedAt, sequence: item.sequence,
      };
      if (!validAttempts(entry.attempts, data.asOf, watch)) return false;
    }
  }
  return true;
}

function snapshot(page: BatchWatchPage): string {
  return JSON.stringify(page.items.map(({ id, generation }) => [id, generation]));
}

export function batchWatchMethods(api: string, options: RequestInit) {
  const endpoint = api + "/report-watch-batches";

  async function requestBatch(
    operationId: string, command: BatchWatchRequest | null, { signal, scopeRevision }: ScopedRequest,
    includeAttempts = false,
  ): Promise<BatchWatchResult> {
    try {
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const request: RequestInit = { ...options, headers, signal, method: "GET" };
      if (includeAttempts) headers.set("X-Rete-Watch-Attempts", "1");
      if (command !== null) {
        headers.set("Content-Type", "application/json");
        request.method = "POST";
        request.referrerPolicy = "strict-origin";
        request.body = JSON.stringify(command);
      }
      const response = await fetch(command === null ? endpoint + "/" + operationId : endpoint, request);
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        return response.status === 401
          ? { ok: false, error: { status: 401, code: "unauthenticated" } }
          : { ok: false, error: { status: 403, code: "forbidden" } };
      }
      signal?.throwIfAborted();
      if (response.status === 400 || response.status === 409) {
        const error = await response.json();
        signal?.throwIfAborted();
        if (response.status === 400 && error?.code === "invalid-watch-batch") return INVALID;
        if (response.status === 409 && error?.code === "stale-watch-batch") {
          return { ok: false, error: { status: 409, code: "stale-watch-batch" } };
        }
        return UNAVAILABLE;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return response.status === 404 ? NOT_FOUND : UNAVAILABLE;
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      if (exactRecord(data, includeAttempts ? ATTEMPT_PAGE_FIELDS : PAGE_FIELDS) && typeof data.scopeRevision === "string" &&
          data.scopeRevision.trim() !== "" && data.scopeRevision !== scopeRevision) {
        return { ok: false, error: { status: 403, code: "forbidden" } };
      }
      if (!validPage(data, operationId, scopeRevision, command, includeAttempts)) return UNAVAILABLE;
      const expectedHash = data.snapshotHash;
      const serialized = snapshot(data);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
      signal?.throwIfAborted();
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      return hash === expectedHash && validPage(data, operationId, scopeRevision, command, includeAttempts) &&
        data.snapshotHash === expectedHash && snapshot(data) === serialized ? { ok: true, data } : UNAVAILABLE;
    } catch {
      signal?.throwIfAborted();
      return UNAVAILABLE;
    }
  }

  return {
    async startWatchBatch(body: BatchWatchRequest, request: ScopedRequest): Promise<BatchWatchResult> {
      request.signal?.throwIfAborted();
      if (!exactRecord(body, ["operationId", "targets"]) || !validReportWatchOperationId(body.operationId) ||
          !validBulkPreflightRequest({ targets: body.targets }) ||
          body.targets.some(({ editVersion }) => !validReportWatchRevision(editVersion))) return INVALID;
      const command = {
        operationId: body.operationId,
        targets: body.targets.map(({ id, editVersion }) => ({ id, editVersion })),
      };
      return requestBatch(command.operationId, command, request);
    },
    async getWatchBatch(
      operationId: string, request: ScopedRequest & { readonly includeAttempts?: boolean },
    ): Promise<BatchWatchResult> {
      request.signal?.throwIfAborted();
      return validReportWatchOperationId(operationId)
        ? requestBatch(operationId, null, request, request.includeAttempts === true) : NOT_FOUND;
    },
  };
}
