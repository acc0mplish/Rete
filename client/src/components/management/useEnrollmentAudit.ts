import { useCallback, useState } from "react";
import type {
  EnrollmentAuditPage, EnrollmentAuditQuery, Inventory, InventoryError, InventoryResult, ManagementSession,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

export type EnrollmentAuditReader = Pick<Inventory, "listEnrollmentAudit">;
export type EnrollmentAuditFilters = Omit<EnrollmentAuditQuery, "cursor">;

export const EMPTY_AUDIT_FILTERS: EnrollmentAuditFilters = { device: "", site: null, action: null };
const PAGE_SIZE = 20;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function scopeEnrollmentAuditPage(
  page: EnrollmentAuditPage,
  session: ManagementSession,
  filters: EnrollmentAuditFilters,
  cursors: readonly (string | null)[],
): InventoryResult<EnrollmentAuditPage> {
  const offset = (cursors.length - 1) * PAGE_SIZE;
  const remaining = page.total - offset;
  if (page.scopeRevision !== session.scopeRevision || !Number.isSafeInteger(page.total) ||
      offset < 0 || remaining < 0 || (offset > 0 && remaining === 0) ||
      page.items.length !== Math.min(remaining, PAGE_SIZE)) return UNAVAILABLE;

  if (remaining > PAGE_SIZE) {
    if (!page.nextCursor?.trim() || page.nextCursor.length > 512 || cursors.includes(page.nextCursor)) return UNAVAILABLE;
  } else if (page.nextCursor !== null) return UNAVAILABLE;

  const allowed = new Set(session.scope.sites.map(site => site.id));
  if (page.items.some(row => !allowed.has(row.siteId) ||
      (filters.site !== null && row.siteId !== filters.site) ||
      (filters.device !== "" && row.id !== filters.device) ||
      (filters.action !== null && row.action !== filters.action))) return UNAVAILABLE;

  return { ok: true, data: page };
}

export function useEnrollmentAudit(
  inventory: EnrollmentAuditReader,
  session: ManagementSession,
  onAccessError: (error: InventoryError) => void,
  editing: boolean,
  initialFilters: EnrollmentAuditFilters = EMPTY_AUDIT_FILTERS,
) {
  const [{ filters, cursors, version }, setRequest] = useState({
    filters: initialFilters,
    cursors: [null] as readonly (string | null)[],
    version: 0,
  });
  const cursor = cursors[cursors.length - 1] ?? null;
  const read = useCallback(async (signal: AbortSignal) => {
    const result = await inventory.listEnrollmentAudit?.({ ...filters, cursor }, {
      scopeRevision: session.scopeRevision, signal,
    });
    // The shell scopes even late authorization failures to the originating session.
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    return result?.ok ? scopeEnrollmentAuditPage(result.data, session, filters, cursors) : result ?? UNAVAILABLE;
  }, [inventory, session, filters, cursor, cursors, onAccessError]);

  const state = useLoad(String(version), editing ? null : read);
  const page = state.kind === "ready" && !state.refreshing ? state.data : null;
  const failure = state.kind === "error" ? state.error : null;

  function apply(next: EnrollmentAuditFilters) {
    setRequest(current => ({ filters: next, cursors: [null], version: current.version + 1 }));
  }
  function previous() {
    if (!page || cursors.length === 1) return;
    setRequest({ filters, cursors: cursors.slice(0, -1), version: version + 1 });
  }
  function next() {
    if (!page?.nextCursor) return;
    setRequest({ filters, cursors: [...cursors, page.nextCursor], version: version + 1 });
  }

  return { page, failure, apply, previous, next, pageNumber: cursors.length, first: () => apply(filters) };
}
