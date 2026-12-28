import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { isPolicyComparison } from "./contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow, Inventory, InventoryError, InventoryResult, LiveInventoryRequest, ScopeRevision } from "./contracts.ts";
import { collectSelection, selectionFailureAction, shouldClearAssignmentSelection, shouldClearPolicySelection,
  shouldClearVersionSourceSelection, toggleSelection } from "./querySelection.ts";

export const MAX_SELECTION = 2_000;
const CAP_MESSAGE = "최대 2,000대까지 선택할 수 있습니다. 검색 범위를 좁히거나 기존 선택을 해제하세요.";
export const VERSION_UNAVAILABLE_MESSAGE = "버전 목표 상태를 조회할 수 없어 버전 필터와 선택을 해제했습니다.";
export const VERSION_CURSOR_EXPIRED_MESSAGE = "버전 필터 조회가 만료되어 선택을 해제했습니다. 다시 선택해 주세요.";
const RETRY_MESSAGE = "검색 결과를 선택하지 못했습니다. 다시 시도해 주세요.";

export function useFleetSelection(
  inventory: Inventory<LiveInventoryRequest>,
  filters: ClientFilters,
  scoped: (signal: AbortSignal) => LiveInventoryRequest & { readonly scopeRevision: ScopeRevision },
  onAccessError: (error: InventoryError) => void,
  resetVersionFilter: () => void,
  origin?: ClientPage,
) {
  const [selection, setSelection] = useState<{ selected: readonly DeviceRow[]; message?: string }>({ selected: [] });
  const [collecting, setCollecting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const abort = useCallback(() => {
    const controller = pending.current;
    pending.current = null;
    controller?.abort();
    return controller !== null;
  }, []);
  useLayoutEffect(() => () => { abort(); }, [abort]);
  const cancel = useCallback((message?: string) => {
    if (!abort()) return;
    setCollecting(false);
    if (message) setSelection(previous => ({ ...previous, message }));
  }, [abort]);
  const clear = useCallback((message?: string) => {
    cancel();
    setSelection(previous => previous.selected.length === 0 && previous.message === message
      ? previous : { selected: [], message });
  }, [cancel]);

  const snapshotFiltered = isPolicyComparison(filters.policyReport) || filters.certificateState != null || filters.preflightChange != null;
  const snapshot = snapshotFiltered && origin
    ? JSON.stringify([origin.scopeRevision, origin.asOf, origin.total, origin.selectionCursor])
    : null;
  const previousSnapshot = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!snapshotFiltered) {
      previousSnapshot.current = null;
      return;
    }
    if (snapshot === null) {
      cancel();
      return;
    }
    if (previousSnapshot.current !== null && previousSnapshot.current !== snapshot) clear();
    previousSnapshot.current = snapshot;
  }, [snapshotFiltered, snapshot, cancel, clear]);

  const apply = (update: (previous: readonly DeviceRow[]) => readonly DeviceRow[]) => {
    setSelection(({ selected }) => {
      const next = update(selected);
      return next.length <= MAX_SELECTION ? { selected: next } : { selected, message: CAP_MESSAGE };
    });
  };
  const toggle = (rows: readonly DeviceRow[]) => {
    if (!pending.current && rows.length > 0) apply(previous => toggleSelection(previous, rows));
  };
  const collect = async () => {
    if (pending.current || (snapshotFiltered && !origin)) return;
    const controller = new AbortController();
    pending.current = controller;
    setCollecting(true);
    setSelection(({ selected }) => ({ selected }));

    let result: InventoryResult<readonly DeviceRow[]>;
    try {
      result = await collectSelection(inventory, filters, scoped(controller.signal), origin);
    } catch {
      result = { ok: false, error: { status: 503, code: "unavailable" } };
    }
    // A canceled collection can still report an access error for the live session.
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    if (pending.current !== controller) return;
    pending.current = null;
    setCollecting(false);
    if (!result.ok) {
      const action = selectionFailureAction(filters, result.error);
      if (action === "reset-version") {
        resetVersionFilter();
        clear(VERSION_UNAVAILABLE_MESSAGE);
      } else if (action === "clear-expired") {
        clear(VERSION_CURSOR_EXPIRED_MESSAGE);
      } else if (shouldClearPolicySelection(filters, result.error) || filters.feature != null ||
        filters.reportMode != null || shouldClearAssignmentSelection(filters, result.error) ||
        shouldClearVersionSourceSelection(filters, result.error)) {
        clear(RETRY_MESSAGE);
      } else {
        setSelection(previous => ({ ...previous, message: RETRY_MESSAGE }));
      }
      return;
    }

    const collected = result.data;
    if (snapshotFiltered) {
      apply(() => collected);
      return;
    }
    apply(previous => {
      const byId = new Map(previous.map(row => [row.id, row]));
      for (const row of collected) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      return [...byId.values()];
    });
  };

  return { ...selection, collecting, cancel, clear, toggle, collect, pending };
}
