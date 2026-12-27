import { useCallback, useState } from "react";
import type {
  AssignmentReceipt, Inventory, InventoryError, InventoryResult, ReceiptPage, ReceiptQuery,
  ReceiptSummary, ScopeRevision,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

export type ReceiptReader = Pick<Inventory, "listReceipts" | "getReceipt">;
type Filters = Omit<ReceiptQuery, "cursor">;

const PAGE_SIZE = 20;
const EMPTY_FILTERS: Filters = { device: "", operationId: "" };
const FIRST_PAGE: readonly (string | null)[] = [null];
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const DISAGREES = { ok: false, error: { status: 404, code: "not-found" } } as const;

export function validateReceiptPage(
  page: ReceiptPage, scopeRevision: ScopeRevision, cursors: readonly (string | null)[],
): InventoryResult<ReceiptPage> {
  const remaining = page.total - (cursors.length - 1) * PAGE_SIZE;
  if (page.scopeRevision !== scopeRevision || !Number.isSafeInteger(page.total) ||
      cursors.length === 0 || remaining < 0 || (remaining === 0 && cursors.length > 1) ||
      page.items.length !== Math.min(remaining, PAGE_SIZE)) return UNAVAILABLE;

  const { nextCursor } = page;
  if (remaining > PAGE_SIZE) {
    if (!nextCursor?.trim() || nextCursor.length > 512 || cursors.includes(nextCursor)) return UNAVAILABLE;
  } else if (nextCursor !== null) return UNAVAILABLE;
  return { ok: true, data: page };
}

export function matchesReceiptSummary(
  summary: ReceiptSummary, receipt: AssignmentReceipt, device: string,
): boolean {
  return receipt.operationId === summary.operationId &&
    receipt.completedAt === summary.completedAt &&
    receipt.snapshotHash === summary.snapshotHash &&
    receipt.targets.length === summary.targetCount &&
    receipt.updated === summary.updated &&
    (device === "" || receipt.targets.some(target => target.id === device));
}

export function useReceiptHistory(
  inventory: ReceiptReader, scopeRevision: ScopeRevision, onAccessError: (error: InventoryError) => void,
) {
  const [request, setRequest] = useState({ filters: EMPTY_FILTERS, cursors: FIRST_PAGE, version: 0 });
  const [selection, setSelected] = useState<ReceiptSummary | null>(null);
  const { filters, cursors, version } = request;
  const guard = useCallback(<T,>(result: InventoryResult<T> | undefined) => {
    // The shell checks session identity. Navigation within that session must still surface denial.
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    return result ?? UNAVAILABLE;
  }, [onAccessError]);

  const list = useCallback(async (signal: AbortSignal) => {
    const result = guard(await inventory.listReceipts?.(
      { ...filters, cursor: cursors.at(-1) ?? null }, { scopeRevision, signal },
    ));
    return result.ok ? validateReceiptPage(result.data, scopeRevision, cursors) : result;
  }, [inventory, filters, cursors, scopeRevision, guard]);
  const state = useLoad(String(version), list);
  const page = state.kind === "ready" && !state.refreshing ? state.data : null;
  const selected = selection && page?.items.includes(selection) ? selection : null;

  const readDetail = useCallback(async (signal: AbortSignal) => {
    if (!selected) return UNAVAILABLE;
    const result = guard(await inventory.getReceipt?.(selected.operationId, { scopeRevision, signal }));
    return result.ok && !matchesReceiptSummary(selected, result.data, filters.device) ? DISAGREES : result;
  }, [selected, inventory, scopeRevision, guard, filters.device]);
  const detail = useLoad(String(version), selected ? readDetail : null);

  function change(nextFilters: Filters, nextCursors: readonly (string | null)[]) {
    setSelected(null);
    setRequest(current => ({ filters: nextFilters, cursors: nextCursors, version: current.version + 1 }));
  }

  return {
    page, selected, detail,
    failure: state.kind === "error" ? state.error : null,
    pageNumber: cursors.length,
    apply: (next: Filters) => change(next, FIRST_PAGE),
    reset: () => change(EMPTY_FILTERS, FIRST_PAGE),
    first: () => change(filters, FIRST_PAGE),
    previous: () => { if (page && cursors.length > 1) change(filters, cursors.slice(0, -1)); },
    next: () => { if (page?.nextCursor) change(filters, [...cursors, page.nextCursor]); },
    open: (summary: ReceiptSummary) => setSelected(current => current === summary ? null : summary),
  };
}
