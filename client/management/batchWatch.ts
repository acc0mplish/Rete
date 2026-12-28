import type {
  BatchRetryRequest, BatchWatchPage, BatchWatchRequest, BatchWatchResult, LiveInventoryRequest, ScopeRevision,
} from "../src/components/management/contracts.ts";
import { exactRecord, positiveInteger, timestamp, validBatchReport, validItem } from "./batchValidation.ts";
import { validBatchLinks } from "./batchLinks.ts";
import { validBatchVersionEntry } from "./batchVersions.ts";
import { validBulkPreflightRequest } from "./bulkPreflight.ts";
import { validVersion } from "./desktopBuild.ts";
import { validAttempts, validReportWatchOperationId, validReportWatchRevision } from "./reportWatch.ts";

const PAGE_FIELDS = ["scopeRevision", "operationId", "startedAt", "snapshotHash", "items"];
const RETRY_FIELDS = ["operationId", "snapshotHash", "asOf", "targets"];
const RETRY_TARGET_FIELDS = ["id", "generation", "watchId", "state", "status", "lastSequence"];
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ATTEMPT_PAGE_FIELDS = [...PAGE_FIELDS, "asOf", "attempts"];
const ATTEMPT_ENTRY_FIELDS = ["id", "watchId", "attempts"];
const FOLLOW_UP_PAGE_FIELDS = [...PAGE_FIELDS, "asOf", "followUp"];
const FOLLOW_UP_ENTRY_FIELDS = ["id", "status", "lastReportAt", "lastSequence"];
const BUILD_PAGE_FIELDS = [...FOLLOW_UP_PAGE_FIELDS, "builds"];
const VERSION_PAGE_FIELDS = [...FOLLOW_UP_PAGE_FIELDS, "versions"];
const LINKS_PAGE_FIELDS = [...PAGE_FIELDS, "links"];
const BUILD_ENTRY_FIELDS = ["id", "build"];
const BUILD_FIELDS = [
  "schemaVersion", "version", "os", "profile", "terminalExcluded", "microphoneExcluded", "receivedAt",
];
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const INVALID = { ok: false, error: { status: 400, code: "invalid-watch-batch" } } as const;
const NOT_FOUND = { ok: false, error: { status: 404, code: "not-found" } } as const;
type ScopedRequest = LiveInventoryRequest & { readonly scopeRevision: ScopeRevision };
type BatchCommand = BatchWatchRequest | BatchRetryRequest;

type BatchMode = "default" | "attempts" | "followUp" | "builds" | "links" | "versions";
const pageFields = {
  default: PAGE_FIELDS, attempts: ATTEMPT_PAGE_FIELDS, followUp: FOLLOW_UP_PAGE_FIELDS, builds: BUILD_PAGE_FIELDS,
  links: LINKS_PAGE_FIELDS, versions: VERSION_PAGE_FIELDS,
};

function validBuildEntry(entry: unknown, report: Record<string, unknown>): boolean {
  if (!exactRecord(entry, BUILD_ENTRY_FIELDS) || entry.id !== report.id) return false;
  if (entry.build === null) return true;
  if (!exactRecord(entry.build, BUILD_FIELDS)) return false;
  const { schemaVersion, version, os, profile, terminalExcluded, microphoneExcluded, receivedAt } = entry.build;
  return schemaVersion === 1 && validVersion(version) &&
    (os === "macos" || os === "windows" || os === "linux") &&
    (profile === "full" || profile === "controller" || profile === "agent") &&
    typeof terminalExcluded === "boolean" && typeof microphoneExcluded === "boolean" &&
    typeof receivedAt === "string" && receivedAt === report.lastReportAt && positiveInteger(report.lastSequence);
}

function validPage(
  data: unknown, operationId: string, scopeRevision: ScopeRevision, command: BatchCommand | null,
  mode: BatchMode,
): data is BatchWatchPage {
  if (!exactRecord(data, pageFields[mode]) || data.scopeRevision !== scopeRevision ||
      data.operationId !== operationId || !validReportWatchRevision(data.snapshotHash) ||
      !Array.isArray(data.items) || data.items.length < 1 || data.items.length > 100 ||
      (command !== null && data.items.length !== command.targets.length)) return false;
  const startedAtText = data.startedAt;
  if (typeof startedAtText !== "string") return false;
  const startedAt = timestamp(startedAtText);
  if (!Number.isFinite(startedAt)) return false;
  if (mode === "links" && !validBatchLinks(data.links, {
    operationId, startedAt: startedAtText, snapshotHash: data.snapshotHash, targetCount: data.items.length,
  })) return false;
  const entries = mode === "attempts" ? data.attempts : data.followUp;
  const builds = data.builds;
  const versions = data.versions;
  const asOf = timestamp(data.asOf);
  if (mode !== "default" && mode !== "links" && (!Array.isArray(entries) || entries.length !== data.items.length ||
      !Number.isFinite(asOf))) return false;
  if (mode === "builds" && (!Array.isArray(builds) || builds.length !== data.items.length)) return false;
  if (mode === "versions" && (!Array.isArray(versions) || versions.length !== data.items.length)) return false;
  const expiresAt = mode === "attempts" ? new Date(startedAt + 900_000).toISOString() : "";
  const ids = new Set<string>();
  const watchIds = new Set<string>();
  const retry = command !== null && "asOf" in command ? command : null;
  const parentWatchIds = new Set(retry?.targets.map(({ watchId }) => watchId));
  for (const [index, item] of data.items.entries()) {
    if (!validItem(item, startedAt) || ids.has(item.id) ||
        (command !== null && item.id !== command.targets[index]?.id)) return false;
    if (retry !== null && (item.generation !== retry.targets[index]?.generation ||
        item.watchId === null || parentWatchIds.has(item.watchId))) return false;
    ids.add(item.id);
    if (item.watchId !== null) {
      if (watchIds.has(item.watchId)) return false;
      watchIds.add(item.watchId);
    }
    if (Array.isArray(entries)) {
      const entry: unknown = entries[index];
      if (mode === "followUp" || mode === "builds" || mode === "versions") {
        if (!exactRecord(entry, FOLLOW_UP_ENTRY_FIELDS) || entry.id !== item.id ||
            !validBatchReport(item, asOf, entry)) return false;
        if (Array.isArray(builds) && !validBuildEntry(builds[index], entry)) return false;
        if (Array.isArray(versions) && !validBatchVersionEntry(versions[index], item, entry)) return false;
        continue;
      }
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

function exactRetryRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return exactRecord(value, fields) && Reflect.ownKeys(value).length === fields.length &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function copyRetry(parentOperationId: string, body: unknown): BatchRetryRequest | null {
  if (!validReportWatchOperationId(parentOperationId) || !exactRetryRecord(body, RETRY_FIELDS)) return null;
  const { operationId, snapshotHash, asOf, targets } = body;
  if (!validReportWatchOperationId(operationId) || operationId === parentOperationId ||
      !validReportWatchRevision(snapshotHash) || typeof asOf !== "string" || !Number.isFinite(timestamp(asOf)) ||
      !Array.isArray(targets) || targets.length < 1 || targets.length > 100) return null;
  const copied: BatchRetryRequest["targets"][number][] = [];
  const ids = new Set<string>();
  for (const target of targets) {
    if (!exactRetryRecord(target, RETRY_TARGET_FIELDS)) return null;
    const { id, generation, watchId, state, status, lastSequence } = target;
    if (typeof id !== "string" || !DEVICE_ID.test(id) || ids.has(id) ||
        !positiveInteger(generation) || !validReportWatchOperationId(watchId) ||
        (state !== "expired" && state !== "interrupted" && state !== "cancelled") ||
        (status !== "delayed" && status !== "long-unreported" && status !== "never-reported")) return null;
    if ((lastSequence !== null && !positiveInteger(lastSequence)) ||
        (status === "never-reported") !== (lastSequence === null)) return null;
    ids.add(id);
    copied.push({ id, generation, watchId, state, status, lastSequence });
  }
  return { operationId, snapshotHash, asOf, targets: copied };
}

export function batchWatchMethods(api: string, options: RequestInit) {
  const endpoint = api + "/report-watch-batches";

  async function requestBatch(
    operationId: string, command: BatchCommand | null, { signal, scopeRevision }: ScopedRequest,
    mode: BatchMode = "default", url = command === null ? endpoint + "/" + operationId : endpoint,
  ): Promise<BatchWatchResult> {
    try {
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const request: RequestInit = { ...options, headers, signal, method: "GET" };
      if (mode === "attempts") headers.set("X-Rete-Watch-Attempts", "1");
      if (mode === "followUp") headers.set("X-Rete-Watch-Follow-Up", "1");
      if (mode === "builds") headers.set("X-Rete-Watch-Builds", "1");
      if (mode === "links") headers.set("X-Rete-Watch-Links", "1");
      if (mode === "versions") headers.set("X-Rete-Watch-Versions", "1");
      if (command !== null) {
        headers.set("Content-Type", "application/json");
        request.method = "POST";
        request.referrerPolicy = "strict-origin";
        request.body = JSON.stringify(command);
      }
      const response = await fetch(url, request);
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
      if (exactRecord(data, pageFields[mode]) && typeof data.scopeRevision === "string" &&
          data.scopeRevision.trim() !== "" && data.scopeRevision !== scopeRevision) {
        return { ok: false, error: { status: 403, code: "forbidden" } };
      }
      if (!validPage(data, operationId, scopeRevision, command, mode)) return UNAVAILABLE;
      const expectedHash = data.snapshotHash;
      const serialized = snapshot(data);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
      signal?.throwIfAborted();
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      return hash === expectedHash && validPage(data, operationId, scopeRevision, command, mode) &&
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
    async retryWatchBatch(
      parentOperationId: string, body: BatchRetryRequest, request: ScopedRequest,
    ): Promise<BatchWatchResult> {
      request.signal?.throwIfAborted();
      const command = copyRetry(parentOperationId, body);
      if (command === null) return INVALID;
      return requestBatch(command.operationId, command, request, "default", endpoint + "/" + parentOperationId + "/retries");
    },
    async getWatchBatch(
      operationId: string, request: ScopedRequest & {
        readonly includeAttempts?: boolean;
        readonly includeFollowUp?: boolean;
        readonly includeBuilds?: boolean;
        readonly includeLinks?: boolean;
        readonly includeVersions?: boolean;
      },
    ): Promise<BatchWatchResult> {
      request.signal?.throwIfAborted();
      const includeAttempts = request.includeAttempts === true;
      const includeFollowUp = request.includeFollowUp === true;
      const includeBuilds = request.includeBuilds === true;
      const includeLinks = request.includeLinks === true;
      const includeVersions = request.includeVersions === true;
      if ([includeAttempts, includeFollowUp, includeBuilds, includeLinks, includeVersions].filter(Boolean).length > 1) {
        return INVALID;
      }
      if (!validReportWatchOperationId(operationId)) return NOT_FOUND;
      return requestBatch(operationId, null, request,
        includeVersions ? "versions" : includeLinks ? "links" : includeBuilds ? "builds" :
          includeFollowUp ? "followUp" : includeAttempts ? "attempts" : "default");
    },
  };
}
