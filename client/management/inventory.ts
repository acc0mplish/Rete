import type {
  AssignmentReceipt, BatchHistoryResult, BulkPreflightResult, ClientPage, ClientQuery, DeviceRecord, EnrollmentAuditPage,
  EnrollmentCodeResult, EnrollmentExceptionResult, EnrollmentProofResult,
  EnrollmentReviewResult, FieldRecoveryResult, Inventory,
  InventoryError, InventoryResult,
  LiveInventoryRequest, ManagementSession, OnboardingPage, PolicyPreviewResult, ReceiptPage, ReportControlResult,
  ReportWatchAuditPage, ReportWatchCommand, ReportWatchResult, RetiredPage, ScopeRevision, SiteReview, SiteReviewResult,
} from "../src/components/management/contracts.ts";
import { ASSIGNMENT_UNAVAILABLE, ATTENTION_MODES, ATTENTION_REASONS, VERSION_SOURCE_UNAVAILABLE,
  matchesAssignmentPage, matchesVersionSourcePage, validSelectionSnapshot } from "../src/components/management/contracts.ts";
import { validatePolicyPage } from "../src/components/management/querySelection.ts";
import { enrollmentReviewError, validEnrollmentReview, validEnrollmentReviewCommand } from "./enrollmentReview.ts";
import { enrollmentProofCommand, enrollmentProofError, validEnrollmentProof } from "./enrollmentProof.ts";
import { enrollmentAuditPath, validEnrollmentAuditPage } from "./enrollmentAudit.ts";
import {
  enrollmentExceptionError, INVALID_ENROLLMENT_EXCEPTION, validEnrollmentException, validEnrollmentExceptionCommand,
} from "./enrollmentException.ts";
import { validEnrollmentExceptionHistory } from "./exceptionHistory.ts";
import { fieldRecoveryError, INVALID_FIELD_RECOVERY, validFieldRecovery, validFieldRecoveryCommand } from "./fieldRecovery.ts";
import { validFieldReturn } from "./fieldReturn.ts";
import { validFirstReceipt } from "./firstReceipt.ts";
import { fieldQueuePath, validFieldQueueCursor, validFieldQueuePage } from "./fieldQueue.ts";
import {
  enrollmentCodeError, enrollmentCodeRequest, freshEnrollmentVerification, INVALID_ENROLLMENT_CODE,
  STALE_ENROLLMENT_CODE, validEnrollmentCode,
} from "./enrollmentCode.ts";
import { validEnrollmentCodeStatus } from "./enrollmentCodeStatus.ts";
import { validEnrollmentCodeSummary } from "./enrollmentCodeSummary.ts";
import { validDetailReportControl, validReportControl } from "./reportControl.ts";
import { validDetailReportRecovery } from "./reportRecovery.ts";
import { validDetailFeatureHistory } from "./featureHistory.ts";
import { validDetailDesktopBuild } from "./desktopBuild.ts";
import { validDesktopHistory } from "./desktopHistory.ts";
import { validPreflightHistory } from "./preflightHistory.ts";
import { validReportCertificate } from "./reportCertificate.ts";
import { validReportWatch, validReportWatchOperationId, validReportWatchRevision } from "./reportWatch.ts";
import { reportWatchAuditPath, validReportWatchAuditPage } from "./reportWatchAudit.ts";
import { batchWatchMethods } from "./batchWatch.ts";
import { validBatchDevice } from "./batchDevice.ts";
import { batchHistoryPath, validBatchHistoryCursor, validBatchHistoryPage, validBatchHistoryQuery } from "./batchHistory.ts";
import { bulkPreflightIdentityMismatch, validBulkPreflightPage, validBulkPreflightRequest } from "./bulkPreflight.ts";
import { validPolicyPreview } from "./policyPreview.ts";
import { validPolicyEvidence } from "./policyEvidence.ts";
import { createDetailFreshnessSession } from "./policyFreshness.ts";
import { validPolicyHistory } from "./policyHistory.ts";
import { validReportModePage } from "./reportMode.ts";
import { retiredPath, validGeneration, validRetiredDates, validRetiredPage, validRetiredRecovery } from "./retired.ts";
import { onboardingPath, validOnboardingPage } from "./onboarding.ts";
import { receiptHistoryPath, validReceiptPage } from "./receiptHistory.ts";
import { serviceAuditSummaryPath, validServiceAuditSummary } from "./serviceAuditSummary.ts";
import { validRelayAlertSummary } from "./relayAlerts.ts";
import { validRelayIncidentSummary } from "./relayIncidents.ts";
import { relayNoticeMethods } from "./relayNotices.ts";
import { validSiteReviewQueue } from "./siteReviewQueue.ts";
import { validSiteReviewHistory } from "./reviewHistory.ts";
import { groupHealthPath, validGroupHealth } from "./groupHealth.ts";
import { groupChangesPath, validGroupChangesPage } from "./groupChanges.ts";
import { groupRecoveriesPath, validGroupRecoveriesPage } from "./groupRecoveries.ts";
import { groupPreflightPath, validGroupPreflightPage } from "./groupPreflight.ts";
import { memberScopesPath, validMemberScopePage } from "./memberScopes.ts";
import { validAssetBatch, validAssetLookup } from "./assetLookup.ts";
import { groupImpactPreview } from "./groupImpact.ts";
import { SESSION_REVISION_HEADER, validSessionRevision } from "./sessionIdentity.ts";
import { teamBookRequest } from "./teamBook.ts";
import { myLoginsRequest } from "./myLogins.ts";
import { teamBookAuditPath, validTeamBookAuditCursor, validTeamBookAuditPage } from "./teamBookAudit.ts";
import { enrollmentHoldMethods } from "./enrollmentHold.ts";
import { enrollmentHoldHistoryRequest } from "./enrollmentHoldHistory.ts";
import { parseTrustRolloutJson, trustRolloutRequest } from "./trustRollout.ts";
const detailFreshness = createDetailFreshnessSession();
const API = "/api/management";
const UNAVAILABLE = { status: 503, code: "unavailable" } as const;
const FORBIDDEN = { status: 403, code: "forbidden" } as const;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FEATURE_STATUSES = new Set([
  "available", "not-included", "policy-blocked", "permission-required", "not-applicable", "unknown",
]);
const REQUEST_OPTIONS = {
  credentials: "same-origin",
  cache: "no-store",
  redirect: "error",
  mode: "same-origin",
} as const;
function responseError(status: number, code: unknown): InventoryError {
  switch (status) {
    case 400: return { status, code: code === "cursor-expired" ? code : "invalid-query" };
    case 401: return { status, code: "unauthenticated" };
    case 403: return code === "no-membership" ? { status, code } : FORBIDDEN;
    case 404: return { status, code: "not-found" };
    default: return UNAVAILABLE;
  }
}
async function get<T>(
  path: string, signal?: AbortSignal, revision?: ScopeRevision, statusOnlyAuthErrors = false,
  detailOptions?: Pick<Parameters<Inventory["getDevice"]>[1],
    "includePolicy" | "includePolicyHistory" | "includeDesktopHistory" | "includeReportCertificate" |
    "includePreflightHistory" | "includeFieldReturn" | "includeFirstReceipt"> & { readonly includeShareCoverage?: boolean },
  onSuccessHeaders?: (headers: Headers) => void,
  includeQueueChanges?: boolean,
  includeQueueEscalation?: boolean,
): Promise<InventoryResult<T>> {
  try {
    const headers = new Headers({ Accept: "application/json" });
    if (revision !== undefined) headers.set("X-Rete-Scope-Revision", revision);
    if (detailOptions?.includePolicy === true) headers.set("X-Rete-Policy-Observation", "1");
    if (detailOptions?.includePolicyHistory === true) headers.set("X-Rete-Policy-History", "1");
    if (detailOptions?.includeDesktopHistory === true) headers.set("X-Rete-Desktop-History", "1");
    if (detailOptions?.includePreflightHistory === true) headers.set("X-Rete-Preflight-History", "1");
    if (detailOptions?.includeFieldReturn === true) headers.set("X-Rete-Field-Return", "1");
    if (detailOptions?.includeFirstReceipt === true) headers.set("X-Rete-First-Receipt", "1");
    if (detailOptions?.includeReportCertificate === true) headers.set("X-Rete-Report-Certificate", "1");
    if (detailOptions?.includeShareCoverage === true) headers.set("X-Rete-Share-Coverage", "1");
    if (includeQueueChanges === true) headers.set("X-Rete-Queue-Changes", "1");
    if (includeQueueEscalation === true) headers.set("X-Rete-Queue-Escalation", "1");
    const response = await fetch(API + path, { ...REQUEST_OPTIONS, headers, signal });
    if (!response.ok) {
      if (statusOnlyAuthErrors && (response.status === 401 || response.status === 403)) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const body = await response.json().catch(() => null);
      // The caller checks whether a known authorization failure still applies to its session.
      if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
      return { ok: false, error: responseError(response.status, body?.code) };
    }
    const data = (path === "/trust-rollout" || path.startsWith("/trust-rollout?")
      ? parseTrustRolloutJson(await response.text())
      : await response.json()) as T;
    signal?.throwIfAborted();
    onSuccessHeaders?.(response.headers);
    return { ok: true, data };
  } catch {
    signal?.throwIfAborted();
    return { ok: false, error: UNAVAILABLE };
  }
}
function checkRevision<T extends { readonly scopeRevision: ScopeRevision }>(
  result: InventoryResult<T>,
  expected: ScopeRevision,
): InventoryResult<T> {
  return result.ok && result.data?.scopeRevision !== expected
    ? { ok: false, error: FORBIDDEN }
    : result;
}
type FeatureQuery = ClientQuery & {
  readonly feature?: string | null;
  readonly featureStatus?: string | null;
};
type FeaturePage = Omit<ClientPage, "items"> & {
  readonly featureFilters?: unknown;
  readonly featureCounts?: Readonly<Record<string, number>>;
  readonly items: readonly (ClientPage["items"][number] & {
    readonly featureReport?: { id: string; status: string };
  })[];
};

const ATTENTION_REASON_SET: ReadonlySet<unknown> = new Set(ATTENTION_REASONS);

function validAttentionQuery(query: FeatureQuery): boolean {
  if (query.attention === undefined || query.attention === null) return true;
  return typeof query.attention === "string" &&
    (ATTENTION_MODES as readonly string[]).includes(query.attention);
}

function validAttentionPage(data: FeaturePage, query: FeatureQuery): boolean {
  if (query.attention === undefined || query.attention === null) return true;
  if (data == null || typeof data !== "object") return false;
  const hasTotal = Object.hasOwn(data, "attentionTotal");
  const hasUnknown = Object.hasOwn(data, "attentionUnknown");
  const { items, total } = data;
  if (!hasTotal && !hasUnknown) {
    // Legacy endpoints ignore the optional parameter and omit attention metadata.
    // They are only acceptable outside a selection run, which would carry selectionCursor.
    return !Object.hasOwn(data, "selectionCursor") &&
      (!Array.isArray(items) || items.every(row =>
        row != null && typeof row === "object" &&
        !Object.hasOwn(row, "attentionReasons") && !Object.hasOwn(row, "selectionCursor")));
  }
  if (!hasTotal || !hasUnknown) return false;
  const attentionTotal: unknown = data.attentionTotal;
  const attentionUnknown: unknown = data.attentionUnknown;
  if (typeof attentionTotal !== "number" || !Number.isSafeInteger(attentionTotal) || attentionTotal < 0 ||
      typeof attentionUnknown !== "number" || !Number.isSafeInteger(attentionUnknown) || attentionUnknown < 0 ||
      !Number.isSafeInteger(total) || total < 0 || !Array.isArray(items) || items.length > total) return false;
  const only = query.attention === "only";
  // attentionTotal counts rows before additional filters may narrow the page.
  if (only && attentionTotal < total) return false;
  if ((only || Object.hasOwn(data, "selectionCursor")) && !validSelectionSnapshot(data)) return false;
  let counted = 0;
  for (const row of items) {
    if (row == null || typeof row !== "object" || !Object.hasOwn(row, "attentionReasons")) return false;
    const reasons: unknown = row.attentionReasons;
    if (!Array.isArray(reasons)) return false;
    if (reasons.some(reason => typeof reason !== "string" || !ATTENTION_REASON_SET.has(reason))) return false;
    if (only && reasons.length === 0) return false;
    if (reasons.length > 0) counted += 1;
  }
  return counted <= attentionTotal;
}

function validFeaturePage(data: FeaturePage, query: FeatureQuery): boolean {
  const { feature, featureStatus: status } = query;
  const { featureCounts, items, total } = data;
  if (data.featureFilters !== true || !Array.isArray(items) ||
      !Number.isSafeInteger(total) || total < 0 || items.length > total ||
      featureCounts == null ||
      typeof featureCounts !== "object" || Array.isArray(featureCounts) ||
      Object.keys(featureCounts).length !== FEATURE_STATUSES.size) return false;

  const remaining = new Map<string, number>();
  let sum = 0;
  for (const key of FEATURE_STATUSES) {
    const count = featureCounts[key];
    if (!Object.hasOwn(featureCounts, key) || typeof count !== "number" ||
        !Number.isSafeInteger(count) || count < 0 ||
        (key === "not-applicable" && feature !== "core.host" && count > 0)) return false;
    remaining.set(key, count);
    sum += count;
  }
  if (!Number.isSafeInteger(sum)) return false;
  const expected = status == null ? sum : remaining.get(status);
  const hasLaterFilter = query.versionState != null || query.status != null || query.attention === "only";
  if (expected == null || (hasLaterFilter ? expected < total : expected !== total)) return false;

  // With an exact total, a full page must exhaust every applicable bucket.
  for (const row of items) {
    const report = row?.featureReport;
    if (report?.id !== feature || (status != null && report.status !== status)) return false;
    const count = remaining.get(report.status);
    if (!count) return false;
    remaining.set(report.status, count - 1);
  }
  return true;
}

function validReceipt(data: AssignmentReceipt, operationId: string): boolean {
  if (data?.operationId !== operationId || typeof data.completedAt !== "string" ||
      !Number.isFinite(Date.parse(data.completedAt)) ||
      !Array.isArray(data.targets) || data.targets.length < 1 || data.targets.length > 100) return false;

  const ids = new Set<string>();
  let updated = 0;
  for (const target of data.targets) {
    if (typeof target?.id !== "string" || !DEVICE_ID.test(target.id) || ids.has(target.id) ||
        !Number.isSafeInteger(target.generation) || target.generation < 1 ||
        (target.outcome !== "updated" && target.outcome !== "unchanged")) return false;
    ids.add(target.id);
    if (target.outcome === "updated") updated++;
  }
  return data.updated === updated;
}

type HashedReceipt = AssignmentReceipt & { readonly snapshotHash: string };

function receiptSnapshot(data: AssignmentReceipt): string {
  return JSON.stringify(data.targets.map(({ id, generation }) => [id, generation]));
}

function validReviewActor(actor: string | null, at: string | null): boolean {
  return actor === null ? at === null
    : typeof actor === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(actor) &&
      typeof at === "string" && at.endsWith("Z") && Number.isFinite(Date.parse(at));
}

function validSiteReview(data: SiteReview, siteId: string): boolean {
  return data?.siteId === siteId &&
    (data.cause === "collection-outage" || data.cause === "report-delay") &&
    Number.isSafeInteger(data.affected) && data.affected > 0 &&
    typeof data.revision === "string" && data.revision.length === 64 &&
    /^[0-9a-f]{64}$/.test(data.revision) &&
    validReviewActor(data.acknowledgedBy, data.acknowledgedAt) &&
    validReviewActor(data.owner, data.claimedAt) &&
    (data.owner === null || data.acknowledgedBy !== null) &&
    validSiteReviewHistory(data.history);
}

async function requestSiteReview(
  siteId: string,
  { signal, scopeRevision }: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision },
  body?: { action: "acknowledge" | "claim"; revision: string },
): Promise<SiteReviewResult> {
  signal?.throwIfAborted();
  const bytes = new TextEncoder().encode(siteId);
  if (!bytes.length || new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) !== siteId) {
    return { ok: false, error: { status: 404, code: "not-found" } };
  }
  const segment = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
  headers.set("X-Rete-Review-History", "1");
  const options: RequestInit = { ...REQUEST_OPTIONS, headers, signal };
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    options.method = "POST";
    options.referrerPolicy = "strict-origin";
    options.body = JSON.stringify({ action: body.action, revision: body.revision });
  }
  try {
    const response = await fetch(API + "/site-reviews/" + segment, options);
    if (!response.ok) {
      // The endpoint's status is sufficient. A stalled error body must not block recovery.
      void response.body?.cancel().catch(() => {});
      if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
      if (response.status === 409) return { ok: false, error: { status: 409, code: "stale-review" } };
      return { ok: false, error: responseError(response.status, undefined) };
    }
    const data = await response.json() as SiteReview;
    signal?.throwIfAborted();
    return validSiteReview(data, siteId)
      ? { ok: true, data }
      : { ok: false, error: UNAVAILABLE };
  } catch {
    signal?.throwIfAborted();
    return { ok: false, error: UNAVAILABLE };
  }
}
export const inventory: Inventory<LiveInventoryRequest> = {
  getTrustRollout: trustRolloutRequest(get),
  ...enrollmentHoldMethods(API, REQUEST_OPTIONS, responseError),
  getEnrollmentHoldHistory: enrollmentHoldHistoryRequest(API, REQUEST_OPTIONS, responseError),
  ...relayNoticeMethods(API, REQUEST_OPTIONS, responseError),
  myLogins: myLoginsRequest(API, REQUEST_OPTIONS, responseError),
  teamBook: teamBookRequest(API, REQUEST_OPTIONS, responseError),
  async listTeamBookAudit(query, { scopeRevision, signal }) {
    signal.throwIfAborted();
    const filters = { ...query };
    const path = teamBookAuditPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    if (filters.cursor !== null && !validTeamBookAuditCursor(filters.cursor)) {
      return { ok: false, error: { status: 400, code: "cursor-expired" } };
    }
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal.throwIfAborted();
    if (!validTeamBookAuditPage(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  previewGroupImpact: groupImpactPreview(API, REQUEST_OPTIONS, responseError),
  async getAssetLookup(id, { signal, scopeRevision }) {
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    const params = new URLSearchParams({ device: id });
    const result = await get<unknown>("/asset-lookup?" + params, signal, scopeRevision, true);
    if (!result.ok) return result;
    if (!validAssetLookup(result.data, id)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async getAssetBatch(ids, { signal, scopeRevision, includeFirstReceipt }) {
    signal?.throwIfAborted();
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    const requestedIds: string[] = [...ids];
    if (new Set(requestedIds).size !== requestedIds.length ||
        requestedIds.some(id => typeof id !== "string" || !DEVICE_ID.test(id))) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const params = new URLSearchParams();
    for (const id of requestedIds) params.append("device", id);
    const result = await get<unknown>("/asset-batch?" + params, signal, scopeRevision, true, { includeFirstReceipt });
    if (!result.ok) return result;
    signal?.throwIfAborted();
    if (!validAssetBatch(result.data, requestedIds, includeFirstReceipt)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  ...batchWatchMethods(API, REQUEST_OPTIONS),
  async getBatchDevice(page, id, { signal, scopeRevision }) {
    signal.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id) || !validReportWatchOperationId(page.operationId)) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    if (page.scopeRevision !== scopeRevision || scopeRevision.trim() === "" || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const original = page.items.find(item => item.id === id);
    if (!original) return { ok: false, error: { status: 404, code: "not-found" } };
    const expected = { ...page };
    const expectedItem = { ...original };
    const params = new URLSearchParams({ operation: expected.operationId, device: id });
    const result = await get<unknown>("/batch-device?" + params, signal, scopeRevision, true);
    if (!result.ok) return result;
    if (result.data && typeof result.data === "object" && "scopeRevision" in result.data &&
        typeof result.data.scopeRevision === "string" && result.data.scopeRevision.trim() !== "" &&
        result.data.scopeRevision !== scopeRevision) return { ok: false, error: FORBIDDEN };
    return validBatchDevice(result.data, expected, expectedItem)
      ? { ok: true, data: result.data }
      : { ok: false, error: UNAVAILABLE };
  },
  async listWatchBatches(query, { signal, scopeRevision }): Promise<BatchHistoryResult> {
    signal?.throwIfAborted();
    if (!validBatchHistoryQuery(query)) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    const { cursor } = query;
    if (cursor !== null && !validBatchHistoryCursor(cursor)) {
      return { ok: false, error: { status: 400, code: "cursor-expired" } };
    }
    const result = await get<unknown>(batchHistoryPath(query), signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    const { data } = result;
    if (!validBatchHistoryPage(data, cursor, query.state)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data }, scopeRevision);
  },
  async enrollmentCodeStatus(id, { signal, scopeRevision }) {
    signal?.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const result = await get<unknown>("/enrollment-code-status/" + id, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    if (!validEnrollmentCodeStatus(result.data, id)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async enrollmentCodeSummary(ids, { signal, scopeRevision }) {
    signal?.throwIfAborted();
    const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20) return invalidQuery;
    const requestedIds = [...ids];
    if (requestedIds.some(id => typeof id !== "string" || !DEVICE_ID.test(id)) ||
        new Set(requestedIds).size !== requestedIds.length) return invalidQuery;
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const query = new URLSearchParams(requestedIds.map(id => ["device", id]));
    const result = await get<unknown>("/enrollment-code-summary?" + query, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    if (!validEnrollmentCodeSummary(result.data, requestedIds)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async issueEnrollmentCode(id, body, { signal, scopeRevision, sessionRevision }): Promise<EnrollmentCodeResult> {
    signal?.throwIfAborted();
    if (!validSessionRevision(sessionRevision)) {
      return { ok: false, error: responseError(401, undefined) };
    }
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    try {
      const command = enrollmentCodeRequest(body);
      if (command === null) return { ok: false, error: INVALID_ENROLLMENT_CODE };
      if (!freshEnrollmentVerification(command)) return { ok: false, error: STALE_ENROLLMENT_CODE };
      const response = await fetch(API + "/enrollment-codes/" + id, {
        ...REQUEST_OPTIONS, signal, method: "POST", referrerPolicy: "strict-origin",
        headers: new Headers({
          Accept: "application/json", "Content-Type": "application/json", "X-Rete-Scope-Revision": scopeRevision,
          [SESSION_REVISION_HEADER]: sessionRevision,
        }),
        body: JSON.stringify(command),
      });
      if (response.status === 400 || response.status === 409) {
        const error = enrollmentCodeError(response.status, await response.json());
        signal?.throwIfAborted();
        if (error != null) return { ok: false, error };
        return { ok: false, error: UNAVAILABLE };
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      return validEnrollmentCode(data, id, command) ? { ok: true, data } : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async enrollmentProof(id, body, { signal, scopeRevision, sessionRevision }): Promise<EnrollmentProofResult> {
    signal?.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    try {
      const command = body === null ? null : enrollmentProofCommand(body);
      if (body !== null && command === null) {
        return { ok: false, error: { status: 400, code: "invalid-enrollment-proof" } };
      }
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const options: RequestInit = { ...REQUEST_OPTIONS, headers, signal, method: "GET" };
      if (command !== null) {
        if (!validSessionRevision(sessionRevision)) {
          return { ok: false, error: responseError(401, undefined) };
        }
        headers.set(SESSION_REVISION_HEADER, sessionRevision);
        headers.set("Content-Type", "application/json");
        options.method = "POST";
        options.referrerPolicy = "strict-origin";
        options.body = JSON.stringify(command);
      }
      const response = await fetch(API + "/enrollment-proofs/" + id, options);
      if (response.status === 400 || response.status === 409) {
        const error = enrollmentProofError(response.status, await response.json());
        signal?.throwIfAborted();
        if (error != null) return { ok: false, error };
        return { ok: false, error: UNAVAILABLE };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      return validEnrollmentProof(data, id, command) ? { ok: true, data } : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async enrollmentReview(id, body, { signal, scopeRevision, sessionRevision }): Promise<EnrollmentReviewResult> {
    signal?.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    if (body !== null && !validEnrollmentReviewCommand(body)) {
      return { ok: false, error: { status: 400, code: "invalid-enrollment-review" } };
    }
    const command = body === null ? null : { ...body };
    try {
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const options: RequestInit = { ...REQUEST_OPTIONS, headers, signal, method: "GET" };
      if (command !== null) {
        if (!validSessionRevision(sessionRevision)) {
          return { ok: false, error: responseError(401, undefined) };
        }
        headers.set(SESSION_REVISION_HEADER, sessionRevision);
        headers.set("Content-Type", "application/json");
        options.method = "POST";
        options.referrerPolicy = "strict-origin";
        options.body = JSON.stringify(command);
      }
      const response = await fetch(API + "/enrollment-reviews/" + id, options);
      if (response.status === 400 || response.status === 409) {
        const error = enrollmentReviewError(response.status, await response.json());
        signal?.throwIfAborted();
        if (error != null) return { ok: false, error };
        return { ok: false, error: UNAVAILABLE };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      return validEnrollmentReview(data, id, command) ? { ok: true, data } : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async reportWatch(id, body, { signal, scopeRevision, includeAttempts }): Promise<ReportWatchResult> {
    signal?.throwIfAborted();
    const withAttempts = includeAttempts === true;
    if (withAttempts && body !== null) {
      return { ok: false, error: { status: 400, code: "invalid-watch" } };
    }
    if (!DEVICE_ID.test(id)) return { ok: false, error: { status: 404, code: "not-found" } };
    const command: ReportWatchCommand | null = body === null ? null : {
      action: body.action, operationId: body.operationId, revision: body.revision,
    };
    if (command !== null &&
        ((command.action !== "start" && command.action !== "cancel") ||
          !validReportWatchOperationId(command.operationId) ||
          !validReportWatchRevision(command.revision))) {
      return { ok: false, error: { status: 400, code: "invalid-watch" } };
    }
    try {
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const options: RequestInit = { ...REQUEST_OPTIONS, headers, signal, method: "GET" };
      if (withAttempts) headers.set("X-Rete-Watch-Attempts", "1");
      if (command !== null) {
        headers.set("Content-Type", "application/json");
        options.method = "POST";
        options.referrerPolicy = "strict-origin";
        options.body = JSON.stringify(command);
      }
      const response = await fetch(API + "/report-watches/" + id, options);
      if (response.status === 400 || response.status === 409) {
        const error = await response.json();
        signal?.throwIfAborted();
        if (response.status === 400 && error?.code === "invalid-watch") {
          return { ok: false, error: { status: 400, code: "invalid-watch" } };
        }
        if (response.status === 409 && error?.code === "stale-watch") {
          return { ok: false, error: { status: 409, code: "stale-watch" } };
        }
        return { ok: false, error: UNAVAILABLE };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      return validReportWatch(data, id, command, withAttempts) ? { ok: true, data } : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async previewPreflight(body, { signal, scopeRevision, includeVersionEvidence, staleOnIdentityMismatch }): Promise<BulkPreflightResult> {
    signal?.throwIfAborted();
    if (!validBulkPreflightRequest(body, 120)) {
      return { ok: false, error: { status: 400, code: "invalid-preflight-preview" } };
    }
    const request = { targets: body.targets.map(({ id, editVersion }) => ({ id, editVersion })) };
    try {
      const response = await fetch(API + "/preflight-preview", {
        ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin", signal,
        headers: {
          Accept: "application/json", "Content-Type": "application/json",
          "X-Rete-Scope-Revision": scopeRevision,
          ...(includeVersionEvidence === true ? { "X-Rete-Version-Evidence": "1" } : {}),
        },
        body: JSON.stringify(request),
      });
      const status = response.status;
      if (status === 401 || status === 403) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, error: responseError(status, undefined) };
      }
      const data = await response.json();
      signal?.throwIfAborted();
      if (status === 400 && data?.code === "invalid-preflight-preview") {
        return { ok: false, error: { status, code: "invalid-preflight-preview" } };
      }
      if ((status === 409 && data?.code === "stale-preflight-preview") ||
          (status === 200 && staleOnIdentityMismatch === true && bulkPreflightIdentityMismatch(data, request, scopeRevision))) {
        return { ok: false, error: { status: 409, code: "stale-preflight-preview" } };
      }
      if (status === 404 && data?.code === "not-found") {
        return { ok: false, error: responseError(status, undefined) };
      }
      return status === 200 && validBulkPreflightPage(data, request, scopeRevision, includeVersionEvidence === true)
        ? { ok: true, data }
        : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async previewPolicy(body, { signal, scopeRevision }): Promise<PolicyPreviewResult> {
    signal?.throwIfAborted();
    try {
      const response = await fetch(API + "/policy-preview", {
        ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin", signal,
        headers: {
          Accept: "application/json", "Content-Type": "application/json",
          "X-Rete-Scope-Revision": scopeRevision,
          "X-Rete-Policy-Observation": "1",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        if (response.status === 409) {
          const error = await response.json();
          signal?.throwIfAborted();
          return error?.code === "stale-preview"
            ? { ok: false, error: { status: 409, code: "stale-preview" } }
            : { ok: false, error: UNAVAILABLE };
        }
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        if (response.status === 400) return { ok: false, error: { status: 400, code: "invalid-preview" } };
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      return validPolicyPreview(data, body, scopeRevision)
        ? { ok: true, data }
        : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async controlReport(id, { action, revision }, { signal, scopeRevision }): Promise<ReportControlResult> {
    signal?.throwIfAborted();
    if (!DEVICE_ID.test(id)) return { ok: false, error: { status: 404, code: "not-found" } };
    try {
      const response = await fetch(API + "/report-controls/" + id, {
        ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin", signal,
        headers: {
          Accept: "application/json", "Content-Type": "application/json",
          "X-Rete-Scope-Revision": scopeRevision,
        },
        body: JSON.stringify({ action, revision }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        if (response.status === 409) return { ok: false, error: { status: 409, code: "stale-control" } };
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      return validReportControl(data, id) && data.suspended === (action === "suspend")
        ? { ok: true, data }
        : { ok: false, error: UNAVAILABLE };
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  getSiteReview: (siteId, request) => requestSiteReview(siteId, request),
  async getSiteReviewQueue({ scopeRevision, signal, includeChanges, includeEscalation }) {
    signal.throwIfAborted();
    if ((includeChanges !== undefined && typeof includeChanges !== "boolean") ||
        (includeEscalation !== undefined && typeof includeEscalation !== "boolean") ||
        (includeEscalation === true && includeChanges !== true)) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    const result = await get<unknown>("/site-review-queue", signal, scopeRevision, true,
      undefined, undefined, includeChanges, includeEscalation);
    if (!result.ok) return result;
    signal.throwIfAborted();
    const { data } = result;
    if (!validSiteReviewQueue(data, includeChanges, includeEscalation)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data }, scopeRevision);
  },
  reviewSite: (siteId, body, request) => requestSiteReview(siteId, request, body),
  async assign(body, scopeRevision, operationId) {
    try {
      const response = await fetch(API + "/assignments", {
        ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin",
        headers: {
          "Content-Type": "application/json", "X-Rete-Scope-Revision": scopeRevision,
          ...(operationId === undefined ? {} : { "X-Rete-Operation-Id": operationId }),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) return { status: response.status };
      const data = await response.json();
      return Number.isInteger(data?.updated) && data.updated >= 0 && data.updated <= body.targets.length
        ? { updated: data.updated } : { status: 503 };
    } catch {
      return { status: 503 };
    }
  },
  async listReceipts(query, { signal, scopeRevision }) {
    const result = await get<ReceiptPage>(receiptHistoryPath(query), signal, scopeRevision);
    if (!result.ok) return result;
    return validReceiptPage(result.data, query, scopeRevision) ? result : { ok: false, error: UNAVAILABLE };
  },
  async getReceipt(operationId, { signal, scopeRevision }) {
    if (!OPERATION_ID.test(operationId)) return { ok: false, error: { status: 404, code: "not-found" } };
    const result = await get<HashedReceipt>("/assignment-receipts/" + operationId, signal, scopeRevision);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    const { data } = result;
    if (!validReceipt(data, operationId) || typeof data.snapshotHash !== "string" ||
        data.snapshotHash.length !== 64 || !/^[0-9a-f]{64}$/.test(data.snapshotHash)) {
      return { ok: false, error: UNAVAILABLE };
    }
    try {
      const expectedHash = data.snapshotHash;
      const snapshot = receiptSnapshot(data);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(snapshot));
      signal?.throwIfAborted();
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (hash === expectedHash && data.snapshotHash === expectedHash &&
          validReceipt(data, operationId) && receiptSnapshot(data) === snapshot) {
        return result;
      }
    } catch {
      signal?.throwIfAborted();
    }
    return { ok: false, error: UNAVAILABLE };
  },
  getSession: ({ signal }) => get<ManagementSession>("/me", signal),
  async listMemberScopes(query, { scopeRevision, signal }) {
    signal.throwIfAborted();
    const filters = { ...query };
    const path = memberScopesPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true, {
      includeShareCoverage: filters.grant !== undefined,
    });
    if (!result.ok) return result;
    signal.throwIfAborted();
    if (!validMemberScopePage(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async getGroupHealth(query, { scopeRevision, signal }) {
    signal.throwIfAborted();
    const filters = { ...query };
    const path = groupHealthPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    if (!validGroupHealth(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async getGroupRecoveries(query, { scopeRevision, signal }) {
    signal.throwIfAborted();
    const filters = { ...query };
    const path = groupRecoveriesPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal.throwIfAborted();
    if (!validGroupRecoveriesPage(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async getGroupPreflight(query, { scopeRevision, signal }) {
    signal.throwIfAborted();
    const filters = { ...query };
    const path = groupPreflightPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal.throwIfAborted();
    if (!validGroupPreflightPage(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async getGroupChanges(query, { scopeRevision, signal }) {
    signal.throwIfAborted();
    const filters = { ...query };
    const path = groupChangesPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    if (!validGroupChangesPage(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async getRelayAlerts({ scopeRevision, signal }) {
    signal?.throwIfAborted();
    const result = await get<unknown>("/relay-alerts", signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    return validRelayAlertSummary(result.data)
      ? checkRevision({ ok: true, data: result.data }, scopeRevision)
      : { ok: false, error: UNAVAILABLE };
  },
  async getRelayIncidents({ scopeRevision, signal }) {
    signal?.throwIfAborted();
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const result = await get<unknown>("/relay-incidents", signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    return validRelayIncidentSummary(result.data)
      ? checkRevision({ ok: true, data: result.data }, scopeRevision)
      : { ok: false, error: UNAVAILABLE };
  },
  async getServiceAuditSummary({ scopeRevision, signal, siteId }) {
    signal?.throwIfAborted();
    const path = serviceAuditSummaryPath(siteId);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    const { data } = result;
    if (!validServiceAuditSummary(data, siteId)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data }, scopeRevision);
  },
  async listReportWatchAudit(id, query, { signal, scopeRevision }): Promise<InventoryResult<ReportWatchAuditPage>> {
    if (!DEVICE_ID.test(id)) return { ok: false, error: { status: 404, code: "not-found" } };
    const filters = { ...query };
    const result = await get<ReportWatchAuditPage>(reportWatchAuditPath(id, filters), signal, scopeRevision, true);
    if (!result.ok) return result;
    const revision = result.data?.scopeRevision;
    if (typeof revision === "string" && revision.trim() !== "" && revision !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    if (!validReportWatchAuditPage(result.data, filters)) return { ok: false, error: UNAVAILABLE };
    return { ok: true, data: result.data };
  },
  async listEnrollmentAudit(query, { signal, scopeRevision }) {
    const filters = { ...query };
    const result = await get<EnrollmentAuditPage>(enrollmentAuditPath(filters), signal, scopeRevision, true);
    if (!result.ok) return result;
    const revision = result.data?.scopeRevision;
    if (typeof revision === "string" && revision.trim() !== "" && revision !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    return validEnrollmentAuditPage(result.data, filters) ? result : { ok: false, error: UNAVAILABLE };
  },
  async fieldRecovery(id, body, { signal, scopeRevision }): Promise<FieldRecoveryResult> {
    signal?.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    if (typeof scopeRevision !== "string" || scopeRevision === "" || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    try {
      if (body !== null && !validFieldRecoveryCommand(body)) {
        return { ok: false, error: INVALID_FIELD_RECOVERY };
      }
      const command = body === null ? null : {
        controlRevision: body.controlRevision, revision: body.revision, action: body.action,
      };
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const options: RequestInit = { ...REQUEST_OPTIONS, headers, signal, method: "GET", referrerPolicy: "strict-origin" };
      if (command !== null) {
        headers.set("Content-Type", "application/json");
        options.method = "POST";
        options.body = JSON.stringify(command);
      }
      const response = await fetch(API + "/field-recoveries/" + id, options);
      if (!response.ok) {
        const { status } = response;
        const errorBody = await response.json().catch(() => null);
        if (status !== 401 && status !== 403) signal?.throwIfAborted();
        if (status === 400 || status === 409) {
          const error = fieldRecoveryError(status, errorBody);
          return error === null ? { ok: false, error: UNAVAILABLE } : { ok: false, error };
        }
        return { ok: false, error: responseError(status, errorBody?.code) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      if (response.status !== 200 || !validFieldRecovery(data, id, command)) {
        return { ok: false, error: UNAVAILABLE };
      }
      return checkRevision({ ok: true, data }, scopeRevision);
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async enrollmentException(id, body, { signal, scopeRevision }): Promise<EnrollmentExceptionResult> {
    signal?.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    try {
      if (body !== null && !validEnrollmentExceptionCommand(body)) {
        return { ok: false, error: INVALID_ENROLLMENT_EXCEPTION };
      }
      const command = body === null ? null : { revision: body.revision, reason: body.reason, retry: body.retry };
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const options: RequestInit = { ...REQUEST_OPTIONS, headers, signal, method: "GET" };
      if (command !== null) {
        headers.set("Content-Type", "application/json");
        options.method = "POST";
        options.referrerPolicy = "strict-origin";
        options.body = JSON.stringify(command);
      }
      const response = await fetch(API + "/enrollment-exceptions/" + id, options);
      if (!response.ok) {
        const { status } = response;
        const errorBody = await response.json().catch(() => null);
        if (status !== 401 && status !== 403) signal?.throwIfAborted();
        if (status === 400 || status === 409) {
          const error = enrollmentExceptionError(status, errorBody);
          if (error !== null) return { ok: false, error };
          return { ok: false, error: UNAVAILABLE };
        }
        return { ok: false, error: responseError(status, errorBody?.code) };
      }
      const data: unknown = await response.json();
      signal?.throwIfAborted();
      if (response.status !== 200 || !validEnrollmentException(data, id, command)) {
        return { ok: false, error: UNAVAILABLE };
      }
      return checkRevision({ ok: true, data }, scopeRevision);
    } catch {
      signal?.throwIfAborted();
      return { ok: false, error: UNAVAILABLE };
    }
  },
  async enrollmentExceptionHistory(id, { signal, scopeRevision }) {
    signal?.throwIfAborted();
    if (typeof id !== "string" || !DEVICE_ID.test(id)) {
      return { ok: false, error: { status: 404, code: "not-found" } };
    }
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    const result = await get<unknown>("/enrollment-exception-history/" + id, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    if (!validEnrollmentExceptionHistory(result.data, id)) return { ok: false, error: UNAVAILABLE };
    return checkRevision({ ok: true, data: result.data }, scopeRevision);
  },
  async listFieldRecovery(query, { signal, scopeRevision }) {
    signal?.throwIfAborted();
    const filters = { ...query };
    if (filters.cursor === "" || typeof scopeRevision !== "string" ||
        !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    if (filters.cursor !== null && !validFieldQueueCursor(filters.cursor)) {
      return { ok: false, error: { status: 400, code: "cursor-expired" } };
    }
    const path = fieldQueuePath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<unknown>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal?.throwIfAborted();
    const data = result.data;
    if (data && typeof data === "object" && "scopeRevision" in data &&
        typeof data.scopeRevision === "string" && data.scopeRevision.trim() !== "" &&
        data.scopeRevision !== scopeRevision) return { ok: false, error: FORBIDDEN };
    return validFieldQueuePage(data, filters) ? { ok: true, data } : { ok: false, error: UNAVAILABLE };
  },
  async listOnboarding(query, { signal, scopeRevision }) {
    const filters = { ...query };
    const path = onboardingPath(filters);
    if (path === null) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const result = await get<OnboardingPage>(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    const revision = result.data?.scopeRevision;
    if (typeof revision === "string" && revision.trim() !== "" && revision !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    return validOnboardingPage(result.data, filters) ? result : { ok: false, error: UNAVAILABLE };
  },
  async listRetired(query, { signal, scopeRevision }) {
    const filters = { ...query };
    if (!validRetiredDates(filters) ||
        (filters.generation !== undefined && !validGeneration(filters.generation)) ||
        !validRetiredRecovery(filters)) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }
    const result = await get<RetiredPage>(retiredPath(filters), signal, scopeRevision);
    if (!result.ok) return result;
    const revision = result.data?.scopeRevision;
    if (typeof revision === "string" && revision.trim() !== "" && revision !== scopeRevision) {
      return { ok: false, error: FORBIDDEN };
    }
    return validRetiredPage(result.data, filters) ? result : { ok: false, error: UNAVAILABLE };
  },
  async listClients(query: FeatureQuery, { signal, scopeRevision }) {
    if (!validAttentionQuery(query)) return { ok: false, error: { status: 400, code: "invalid-query" } };
    const params = new URLSearchParams({
      q: query.q,
      sort: query.sort.by,
      direction: query.sort.direction,
      limit: String(query.limit),
    });
    for (const key of [
      "site", "group", "os", "status", "cursor", "versionState", "feature", "featureStatus", "reportMode", "policyReport",
      "assignmentGap", "versionSource", "desktopChange", "certificateState", "preflightChange", "attention",
    ] as const) {
      const value = query[key];
      if (value !== null && value !== undefined) params.set(key, value);
    }
    const response = checkRevision(await get<FeaturePage>("/clients?" + params, signal, scopeRevision), scopeRevision);
    if (response.ok && !matchesVersionSourcePage(query, response.data)) return VERSION_SOURCE_UNAVAILABLE;
    if (response.ok && !validAttentionPage(response.data, query)) return { ok: false, error: UNAVAILABLE };
    const result = validatePolicyPage(query, response);
    if (result.ok && !matchesAssignmentPage(query, result.data)) return ASSIGNMENT_UNAVAILABLE;
    return result.ok && (!validReportModePage(result.data, query) ||
      (query.feature != null && !validFeaturePage(result.data, query)))
      ? { ok: false, error: UNAVAILABLE }
      : result;
  },
  async getDevice(id, request) {
    const { signal, scopeRevision, includePolicy, includePolicyHistory, includeDesktopHistory,
      includeReportCertificate, includePreflightHistory, includeFieldReturn, includeFirstReceipt } = request;
    if (!DEVICE_ID.test(id)) return { ok: false, error: { status: 404, code: "not-found" } };
    const account = detailFreshness.capture(scopeRevision);
    let responseRevision: string | null = null;
    const result = checkRevision(await get<{ scopeRevision: ScopeRevision; device: DeviceRecord; policyFreshness?: unknown }>(
      "/clients/" + id, signal, scopeRevision, false, request, headers => { responseRevision = headers.get(SESSION_REVISION_HEADER); },
    ), scopeRevision);
    if (!result.ok) return result;
    const { device } = result.data;
    if (device?.id !== id) return { ok: false, error: { status: 404, code: "not-found" } };
    return validDetailReportControl(device) && validDetailReportRecovery(device) &&
      validPolicyEvidence(device, includePolicy) && validPolicyHistory(device, includePolicy, includePolicyHistory) &&
      validDetailFeatureHistory(device) &&
      validDetailDesktopBuild(device) && validDesktopHistory(device, includeDesktopHistory) &&
      validPreflightHistory(device, includePreflightHistory) &&
      validFieldReturn(device, includeFieldReturn) &&
      validFirstReceipt(device, includeFirstReceipt) &&
      validReportCertificate(device, includeReportCertificate) &&
      (device.reportWatchSupported === undefined || device.reportWatchSupported === true)
      ? { ok: true, data: detailFreshness.parse(result.data, account, responseRevision, includePolicy) }
      : { ok: false, error: UNAVAILABLE };
  },
};
export async function readConsoleSession(
  signal?: AbortSignal,
): Promise<{ result: InventoryResult<ManagementSession>; revision: string | null; deadline?: number }> {
  const ticket = detailFreshness.begin();
  const started = performance.now();
  let revision: string | null = null;
  let deadline = NaN;
  const result = await get<ManagementSession>("/me", signal, undefined, false, undefined, headers => {
    revision = headers.get(SESSION_REVISION_HEADER);
    const value = headers.get("X-Rete-Session-Remaining-Ms");
    if (value !== null && /^[1-9][0-9]{0,6}$/.test(value) && Number(value) <= 1_800_000) {
      deadline = started + Number(value);
    }
  });
  const verified = validSessionRevision(revision) && deadline > performance.now();
  detailFreshness.confirm(ticket, result.ok && verified ? result.data : undefined, revision ?? undefined, deadline);
  if (!result.ok) return { result, revision: null };
  if (!verified) return { result: { ok: false, error: UNAVAILABLE }, revision: null };
  return { result, revision, deadline };
}
export async function postLogout(revision?: string): Promise<boolean> {
  const options: RequestInit = {
    ...REQUEST_OPTIONS, method: "POST", referrerPolicy: "strict-origin",
  };
  if (arguments.length !== 0) {
    if (!validSessionRevision(revision)) return false;
    options.headers = new Headers({ [SESSION_REVISION_HEADER]: revision });
  }
  // Fetch supplies the protected Origin header for this same-origin POST.
  const response = await fetch("/auth/logout", options);
  return response.status === 204;
}
