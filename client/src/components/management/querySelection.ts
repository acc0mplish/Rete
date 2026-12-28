import { ASSIGNMENT_UNAVAILABLE, CERTIFICATE_STATE_UNAVAILABLE, DESKTOP_CHANGE_UNAVAILABLE, MAX_PAGE_SIZE, POLICY_UNAVAILABLE, PREFLIGHT_CHANGE_UNAVAILABLE, VERSION_SOURCES, VERSION_SOURCE_UNAVAILABLE,
  clientQuery, isPolicyComparison, matchesAssignmentPage, matchesCertificateStatePage, matchesDesktopChangePage, matchesPolicyPage, matchesPreflightChangePage, matchesVersionSourcePage } from "./contracts.ts";
import type {
  ClientFilters, ClientPage, DeviceRow, FeatureStatus, Inventory, InventoryError, InventoryResult, LiveInventoryRequest,
  ScopeRevision, VersionSource,
} from "./contracts.ts";

const MAX_PAGES = 20;
const INVALID_QUERY = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
const FORBIDDEN = { ok: false, error: { status: 403, code: "forbidden" } } as const;
export const FEATURE_UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
export const REPORT_MODE_UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const FEATURE_STATUSES: readonly FeatureStatus[] = [
  "available", "not-included", "policy-blocked", "permission-required", "not-applicable", "unknown",
];

export function matchesFeaturePage(filters: ClientFilters, page: ClientPage): boolean {
  const { feature, featureStatus } = filters;
  if (feature == null) return featureStatus == null;
  const counts = page.featureCounts;
  return page.featureFilters === true && counts != null
    && FEATURE_STATUSES.every(status => Object.hasOwn(counts, status)
      && Number.isInteger(counts[status]) && counts[status] >= 0)
    && (featureStatus == null || FEATURE_STATUSES.includes(featureStatus))
    && (featureStatus !== "not-applicable" || feature === "core.host")
    && Array.isArray(page.items) && page.items.every((row: DeviceRow) => {
      const report = row?.featureReport;
      return report?.id === feature && FEATURE_STATUSES.includes(report.status)
        && (report.status !== "not-applicable" || feature === "core.host")
        && (featureStatus == null || report.status === featureStatus);
    });
}

export function matchesReportModePage(filters: ClientFilters, page: ClientPage): boolean {
  const { reportMode, featureStatus, versionState, status } = filters;
  if (reportMode == null) return true;
  const counts = page.reportModeCounts;
  if ((reportMode !== "accepting" && reportMode !== "suspended") || counts == null
    || !Number.isSafeInteger(counts.accepting) || counts.accepting < 0
    || !Number.isSafeInteger(counts.suspended) || counts.suspended < 0
    || !Number.isSafeInteger(counts.accepting + counts.suspended)) return false;

  const count = counts[reportMode];
  const hasLaterFilter = featureStatus != null || versionState != null || status != null;
  return Number.isSafeInteger(page.total) && page.total >= 0
    && (hasLaterFilter ? count >= page.total : count === page.total)
    && Array.isArray(page.items) && page.items.length <= page.total
    && page.items.every(row => row != null
      && row.reportSuspended === (reportMode === "suspended" ? true : undefined));
}

export function policyFilterBlocked(filters: ClientFilters, policyAvailable: boolean): boolean {
  return !policyAvailable && (filters.policyReport != null || filters.desktopChange != null ||
    filters.preflightChange != null || filters.certificateState != null);
}

export function validatePolicyPage(filters: ClientFilters, result: InventoryResult<ClientPage>): InventoryResult<ClientPage> {
  if (!result.ok) return result;
  const policyComparison = isPolicyComparison(filters.policyReport);
  if (policyComparison && !matchesPolicyPage(filters, result.data)) return POLICY_UNAVAILABLE;
  if (!matchesPreflightChangePage(filters, result.data)) return PREFLIGHT_CHANGE_UNAVAILABLE;
  if (!matchesCertificateStatePage(filters, result.data)) return CERTIFICATE_STATE_UNAVAILABLE;
  if (!matchesDesktopChangePage(filters, result.data)) return DESKTOP_CHANGE_UNAVAILABLE;
  return policyComparison || matchesPolicyPage(filters, result.data) ? result : POLICY_UNAVAILABLE;
}

export function shouldClearAssignmentSelection(filters: ClientFilters, error: InventoryError): boolean {
  return filters.assignmentGap != null || (error.status === 503 && error.assignmentMismatch === true);
}

export function shouldClearVersionSourceSelection(filters: ClientFilters, error: InventoryError): boolean {
  return filters.versionSource != null || (error.status === 503 && error.versionSourceMismatch === true);
}

export function shouldClearPolicySelection(filters: ClientFilters, error: InventoryError): boolean {
  return filters.policyReport != null || filters.desktopChange != null ||
    filters.preflightChange != null || filters.certificateState != null ||
    (error.status === 503 && (error.policyMismatch === true || error.desktopChangeMismatch === true ||
      error.preflightChangeMismatch === true || error.certificateStateMismatch === true));
}

export function selectionFailureAction(filters: ClientFilters, error: InventoryError) {
  if (filters.versionState != null) {
    if (error.code === "invalid-query") return "reset-version";
    if (error.code === "cursor-expired") return "clear-expired";
  }
  return "retry";
}

export async function collectSelection(
  inventory: Inventory<LiveInventoryRequest>,
  filters: ClientFilters,
  request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision },
  origin?: ClientPage,
): Promise<InventoryResult<readonly DeviceRow[]>> {
  const snapshot = { ...filters, sort: { ...filters.sort } };
  const { signal, scopeRevision } = request;
  const rows: DeviceRow[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  const policyComparison = isPolicyComparison(snapshot.policyReport);
  const snapshotFiltered = policyComparison || snapshot.certificateState != null || snapshot.preflightChange != null;
  const snapshotUnavailable = policyComparison ? POLICY_UNAVAILABLE
    : snapshot.preflightChange != null ? PREFLIGHT_CHANGE_UNAVAILABLE : CERTIFICATE_STATE_UNAVAILABLE;
  const selectionPage = snapshotFiltered ? origin : undefined;
  if (snapshotFiltered && !selectionPage) return snapshotUnavailable;
  if (selectionPage) {
    if (selectionPage.scopeRevision !== scopeRevision) return FORBIDDEN;
    const validated = validatePolicyPage(snapshot, { ok: true, data: selectionPage });
    if (!validated.ok) return validated;
  }
  const selectionCursor = selectionPage?.selectionCursor;
  let cursor = selectionCursor ?? null;
  if (cursor !== null) cursors.add(cursor);
  let asOf = selectionPage?.asOf;
  let total = selectionPage?.total;
  if (selectionPage && (selectionPage.total < 1 || selectionPage.total > MAX_PAGES * MAX_PAGE_SIZE)) {
    return INVALID_QUERY;
  }
  let sourceCounts: ClientPage["versionSourceCounts"];
  const sourceRows: Record<VersionSource, number> = { desktop: 0, other: 0, unreported: 0 };

  for (let page = 0; page < MAX_PAGES; page++) {
    signal?.throwIfAborted();
    const result = await inventory.listClients(
      clientQuery(snapshot, cursor, MAX_PAGE_SIZE), { ...request, scopeRevision, signal },
    );
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) return result;
    signal?.throwIfAborted();
    if (!result.ok) return result;

    const data = result.data;
    if (data.scopeRevision !== scopeRevision) return FORBIDDEN;
    if (!matchesVersionSourcePage(snapshot, data)) return VERSION_SOURCE_UNAVAILABLE;
    const counts = data.versionSourceCounts;
    if (page === 0) {
      sourceCounts = counts === undefined ? undefined : { ...counts };
    } else if ((sourceCounts === undefined) !== (counts === undefined) ||
      VERSION_SOURCES.some(source => sourceCounts?.[source] !== counts?.[source])) {
      return VERSION_SOURCE_UNAVAILABLE;
    }
    const policyResult = validatePolicyPage(snapshot, result);
    if (!policyResult.ok) return policyResult;
    if (!matchesAssignmentPage(snapshot, data)) return ASSIGNMENT_UNAVAILABLE;
    if (!matchesReportModePage(snapshot, data)) return REPORT_MODE_UNAVAILABLE;
    if (snapshot.versionState != null && data.versionCounts === undefined) return INVALID_QUERY;
    if (!matchesFeaturePage(snapshot, data)) return FEATURE_UNAVAILABLE;
    if (snapshotFiltered && (data.selectionCursor !== selectionCursor ||
      data.asOf !== asOf || data.total !== total)) return snapshotUnavailable;
    if (page === 0 && !snapshotFiltered) {
      asOf = data.asOf;
      total = data.total;
    }
    if (typeof asOf !== "string" || asOf.length === 0 || data.asOf !== asOf
      || total === undefined || !Number.isInteger(total) || total < 1 || total > MAX_PAGES * MAX_PAGE_SIZE
      || data.total !== total || !Array.isArray(data.items)
      || data.items.length < 1 || data.items.length > MAX_PAGE_SIZE
      || rows.length + data.items.length > total) return INVALID_QUERY;

    for (const row of data.items as readonly DeviceRow[]) {
      if (typeof row?.id !== "string" || row.id.trim() === "" || ids.has(row.id)
        || typeof row.editVersion !== "string" || row.editVersion.trim() === ""
        || (snapshot.versionState != null && row.versionTarget?.state !== snapshot.versionState)) return INVALID_QUERY;
      const source = row.versionSource;
      if (sourceCounts !== undefined && source !== undefined && ++sourceRows[source] > sourceCounts[source]) {
        return VERSION_SOURCE_UNAVAILABLE;
      }
      ids.add(row.id);
      rows.push(row);
    }

    const next = data.nextCursor;
    if (next === null) return rows.length === total ? { ok: true, data: rows } : INVALID_QUERY;
    if (typeof next !== "string" || next.trim() === "" || cursors.has(next) || rows.length === total) {
      return INVALID_QUERY;
    }
    cursors.add(next);
    cursor = next;
  }

  return INVALID_QUERY;
}

export function toggleSelection(previous: readonly DeviceRow[], rows: readonly DeviceRow[]): readonly DeviceRow[] {
  if (rows.length === 0) return previous;

  const selected = new Map(previous.map(row => [row.id, row]));
  if (rows.every(row => selected.has(row.id))) {
    for (const row of rows) selected.delete(row.id);
  } else {
    for (const row of rows) {
      if (!selected.has(row.id)) selected.set(row.id, row);
    }
  }
  return [...selected.values()];
}
