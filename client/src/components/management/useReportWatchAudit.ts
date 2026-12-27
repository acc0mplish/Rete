import { useCallback, useState } from "react";
import type {
  Inventory, InventoryError, InventoryResult, ReportControl, ReportWatchAuditPage, ReportWatchAuditQuery, ScopeRevision,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

type Binding = Pick<ReportControl, "id" | "generation" | "revision">;
type Filters = Omit<ReportWatchAuditQuery, "cursor">;

export interface ReportWatchAuditReader {
  readonly control: Binding;
  readonly inventory: Pick<Inventory, "listReportWatchAudit">;
  readonly scopeRevision: ScopeRevision;
  readonly onAccessError: (error: InventoryError) => void;
}

const EMPTY_FILTERS: Filters = { operationId: "", state: null };
const FIRST_PAGE: readonly (string | null)[] = [null];
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function validateReportWatchAuditPage(
  page: ReportWatchAuditPage, binding: Binding, scopeRevision: ScopeRevision, cursors: readonly (string | null)[],
): InventoryResult<ReportWatchAuditPage | null> {
  if (page.scopeRevision !== scopeRevision) return { ok: false, error: { status: 403, code: "forbidden" } };
  if (page.id !== binding.id || page.generation !== binding.generation || page.revision !== binding.revision) {
    return { ok: true, data: null };
  }

  const remaining = page.total - (cursors.length - 1) * 20;
  if (!Number.isSafeInteger(page.total) || remaining < 0 || (remaining === 0 && cursors.length > 1) ||
      page.items.length !== Math.min(20, remaining)) return UNAVAILABLE;
  const { nextCursor } = page;
  if (remaining > 20) {
    if (!nextCursor?.trim() || nextCursor.length > 512 || cursors.includes(nextCursor)) return UNAVAILABLE;
  } else if (nextCursor !== null) return UNAVAILABLE;
  return { ok: true, data: page };
}

export function useReportWatchAudit({ control, inventory, scopeRevision, onAccessError }: ReportWatchAuditReader) {
  const { id, generation, revision } = control;
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [request, setRequest] = useState({ cursors: FIRST_PAGE, version: 0, applied: true });
  const { cursors, version, applied } = request;
  const list = useCallback(async (signal: AbortSignal) => {
    const result = await inventory.listReportWatchAudit?.(id, {
      ...filters, cursor: cursors.at(-1) ?? null,
    }, { scopeRevision, signal });
    const checked = result?.ok
      ? validateReportWatchAuditPage(result.data, { id, generation, revision }, scopeRevision, cursors)
      : result ?? UNAVAILABLE;
    // Still report denials from cancelled reads. The shell guards the active account.
    if (!checked.ok && (checked.error.status === 401 || checked.error.status === 403)) {
      onAccessError(checked.error);
    }
    return checked;
  }, [inventory, id, generation, revision, scopeRevision, filters, cursors, onAccessError]);

  const load = useLoad(String(version), applied ? list : null);
  const ready = load.kind === "ready" && !load.refreshing;
  const page = ready ? load.data : null;

  function change(nextCursors: readonly (string | null)[], applied = true) {
    setRequest(current => ({ cursors: nextCursors, version: current.version + 1, applied }));
  }

  return {
    filters, applied, page,
    detailChanged: ready && load.data === null,
    failure: load.kind === "error" ? load.error : null,
    pageNumber: cursors.length,
    edit(next: Filters) {
      setFilters(next);
      change(FIRST_PAGE, false);
    },
    first: () => change(FIRST_PAGE),
    reset() {
      setFilters(EMPTY_FILTERS);
      change(FIRST_PAGE);
    },
    previous() { if (page && cursors.length > 1) change(cursors.slice(0, -1)); },
    next() { if (page?.nextCursor) change([...cursors, page.nextCursor]); },
  };
}
