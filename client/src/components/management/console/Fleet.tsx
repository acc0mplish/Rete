import { useCallback, useEffect, useRef, useState } from "react";
import { clientQuery, DEFAULT_PAGE_SIZE, type ClientFilters, type ClientPage, type DeviceRow, type Inventory, type LiveInventoryRequest, type ManagementSession } from "../contracts.ts";
import { BulkPreflight } from "../BulkPreflight.tsx";
import { collectSelection } from "../querySelection.ts";
import { BulkRecheck } from "./BulkRecheck.tsx";
import { parseSessionDuty } from "./EmployeeDesk.tsx";
import { FleetTable } from "./FleetTable.tsx";
import { FleetTools } from "./FleetTools.tsx";
import { Inspector } from "./Inspector.tsx";
import "./fleet.css";

const DEFAULT_FILTERS: ClientFilters = { q: "", status: null, site: null, group: null, os: null, sort: { by: "name", direction: "asc" } };
export type FleetView = "list" | "grid";
export type FleetSelection = { readonly id: string; readonly generation: string };
export type AttentionSupport = "unknown" | "supported" | "unsupported";
export type FleetContext = {
  readonly filters: ClientFilters;
  readonly view: FleetView;
  readonly hiddenColumns: readonly string[];
  readonly cursor: string | null;
  readonly cursorStack: readonly (string | null)[];
  readonly selected: FleetSelection | null;
  readonly attentionSupport?: AttentionSupport;
};
const normalizeAttentionSupport = (value: unknown): AttentionSupport =>
  value === "supported" || value === "unsupported" ? value : "unknown";
type Props = {
  session: ManagementSession; inventory: Inventory<LiveInventoryRequest>; ko: boolean; onRefresh: () => void; admin: boolean; searchRequest: number;
  restore?: FleetContext | null;
  onContext?: (context: FleetContext) => void;
  onContextInvalidated?: () => void;
};
type LoadError = "access" | "load" | "scope";
type GridScrollSnapshot = {
  readonly top: number;
  readonly view: FleetView;
  readonly cursor: string | null;
  readonly cursorStack: readonly (string | null)[];
  readonly query: string;
  readonly scopeRevision: string;
};
const getNarrow = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1000px)").matches;
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const filtersEqual = (a: ClientFilters, b: ClientFilters) => (a.versionState ?? null) === (b.versionState ?? null) && (a.attention ?? null) === (b.attention ?? null) && a.q === b.q && a.status === b.status && a.site === b.site && a.group === b.group && a.os === b.os && a.sort.by === b.sort.by && a.sort.direction === b.sort.direction;
const filterSignature = (filters: ClientFilters): string => JSON.stringify([
  filters.q, filters.status, filters.site, filters.group, filters.os,
  filters.sort.by, filters.sort.direction, filters.versionState ?? null, filters.attention ?? null,
]) ?? "";
const sameCursorStack = (a: readonly (string | null)[], b: readonly (string | null)[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);
const scrollMatches = (
  snapshot: GridScrollSnapshot, view: FleetView, cursor: string | null,
  cursorStack: readonly (string | null)[], query: string, scopeRevision: string,
): boolean =>
  snapshot.view === view && snapshot.cursor === cursor && sameCursorStack(snapshot.cursorStack, cursorStack) &&
  snapshot.query === query && snapshot.scopeRevision === scopeRevision;
const hasAttentionMetadata = (page: ClientPage): boolean =>
  typeof page.attentionTotal === "number" && typeof page.attentionUnknown === "number";
function queryFiltersFor(filters: ClientFilters, support: AttentionSupport): ClientFilters {
  if (support === "unsupported") return filters.attention == null ? filters : { ...filters, attention: null };
  if (support === "supported") {
    const attention = filters.attention === "only" ? "only" : "summary";
    return filters.attention === attention ? filters : { ...filters, attention };
  }
  return filters;
}
const REFRESH_GUARD_MS = 30_000;
const MAX_COLLECTED = 120;
const refreshGuard = new WeakMap<object, { scopeRevision: string; at: number }>();
type CollectError = "limit" | "version" | "count" | "load" | "conflict";
const editVersionOf = (row: DeviceRow): unknown => (row as unknown as { editVersion?: unknown }).editVersion;
const hasEditVersion = (row: DeviceRow): boolean => {
  const version = editVersionOf(row);
  return (typeof version === "string" && version.trim() !== "") || (typeof version === "number" && Number.isFinite(version));
};
const rowSignature = (row: DeviceRow): string => JSON.stringify(row) ?? "";
const rowGeneration = (row: DeviceRow): string => {
  const generation = (row as unknown as { generation?: unknown }).generation;
  if ((typeof generation === "string" && generation.trim() !== "") || (typeof generation === "number" && Number.isFinite(generation))) {
    return `g:${String(generation)}`;
  }
  if (hasEditVersion(row)) return `v:${String(editVersionOf(row))}`;
  const signature = rowSignature(row);
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < signature.length; index += 1) {
    const code = signature.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193);
    right = Math.imul(right ^ code, 0x85ebca6b);
    right = (right << 13) | (right >>> 19);
  }
  return `s:${(left >>> 0).toString(36)}:${(right >>> 0).toString(36)}:${signature.length.toString(36)}`;
};
const errorStatus = (error: unknown): number | null => {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return null;
};
const isScopeError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const kind = "kind" in error ? (error as { kind?: unknown }).kind : undefined;
  return kind === "scope" || kind === "stale";
};
const isExpiredCursorError = (error: unknown): boolean => {
  if (errorStatus(error) === 410) return true;
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; kind?: unknown; reason?: unknown; message?: unknown };
  return [record.code, record.kind, record.reason, record.message].some(value => {
    if (typeof value !== "string") return false;
    const label = value.toLowerCase();
    if (label === "expired") return true;
    return (label.includes("cursor") || label.includes("page")) &&
      (label.includes("expir") || label.includes("invalid") || label.includes("gone") || label.includes("stale"));
  });
};

function focusRow(root: HTMLElement | null, id: string): boolean {
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id.replace(/["\\]/g, "\\$&");
  const button = root?.querySelector<HTMLButtonElement>(`button[data-device-id="${escaped}"]`);
  button?.focus({ preventScroll: true });
  return Boolean(button);
}

export function Fleet({ session, inventory, ko, onRefresh, admin, searchRequest, restore = null, onContext, onContextInvalidated }: Props) {
  const canList = session.permissions.clients;
  const hasInitialSearch = searchRequest > 0;
  const initialRestoreRef = useRef<FleetContext | null>(hasInitialSearch ? null : (restore ?? null));
  const initialRestore = initialRestoreRef.current;
  const restoredAttentionSupport = normalizeAttentionSupport(initialRestore?.attentionSupport);
  const [filters, setFilters] = useState<ClientFilters>(() => initialRestore
    ? { ...DEFAULT_FILTERS, ...initialRestore.filters, sort: { ...DEFAULT_FILTERS.sort, ...initialRestore.filters.sort } }
    : hasInitialSearch
      ? { ...DEFAULT_FILTERS, attention: "summary", status: null, versionState: null }
      : { ...DEFAULT_FILTERS, attention: "only" });
  const [page, setPage] = useState<ClientPage | null>(null);
  const [attentionSupport, setAttentionSupport] = useState<AttentionSupport>(restoredAttentionSupport);
  const attentionSupportRef = useRef<AttentionSupport>(restoredAttentionSupport);
  const updateAttentionSupport = useCallback((support: AttentionSupport) => {
    attentionSupportRef.current = support;
    setAttentionSupport(current => current === support ? current : support);
  }, []);
  const [view, setView] = useState<FleetView>(() => initialRestore?.view === "grid" ? "grid" : "list");
  const [hiddenColumns, setHiddenColumns] = useState<string[]>(() => initialRestore ? [...initialRestore.hiddenColumns] : []);
  const [cursor, setCursor] = useState<string | null>(() => initialRestore?.cursor ?? null);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>(() => initialRestore ? [...initialRestore.cursorStack] : []);
  const [checked, setChecked] = useState<string[]>([]); const [selectedRow, setSelectedRow] = useState<DeviceRow | null>(null);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [explicit, setExplicit] = useState(false); const [narrow, setNarrow] = useState(getNarrow);
  const [loading, setLoading] = useState(canList); const [error, setError] = useState<LoadError | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [conflict, setConflict] = useState(false);
  const [collected, setCollected] = useState<DeviceRow[]>([]); const [collecting, setCollecting] = useState(false);
  const [collectError, setCollectError] = useState<CollectError | null>(null);
  const rootRef = useRef<HTMLDivElement>(null); const panelRef = useRef<HTMLDivElement>(null); const openerRef = useRef<HTMLElement | null>(null);
  const dismissedRef = useRef(false); const requestSeq = useRef(0); const refreshRef = useRef(onRefresh);
  const pendingReselectRef = useRef<{ id: string; explicit: boolean } | null>(null);
  const restoreSelectionRef = useRef<FleetSelection | null>(initialRestore?.selected ?? null);
  const resultsSnapshotRef = useRef<GridScrollSnapshot | null>(null);
  const onContextRef = useRef(onContext);
  const onContextInvalidatedRef = useRef(onContextInvalidated);
  const reselectRef = useRef<AbortController | null>(null); const reselectSeq = useRef(0);
  const collectRef = useRef<AbortController | null>(null); const collectSeq = useRef(0);
  const skipNextListEffectRef = useRef(false);
  const narrowRef = useRef(narrow);
  const scopeRevisionRef = useRef(session.scopeRevision);
  const previousScopeRevisionRef = useRef(session.scopeRevision);
  const searchSeenRef = useRef(hasInitialSearch ? searchRequest : 0);
  refreshRef.current = onRefresh;
  scopeRevisionRef.current = session.scopeRevision;
  narrowRef.current = narrow;
  onContextRef.current = onContext;
  onContextInvalidatedRef.current = onContextInvalidated;
  const selectedId = selectedRow?.id ?? null;

  const cancelReselect = useCallback(() => {
    reselectRef.current?.abort(); reselectRef.current = null; reselectSeq.current += 1;
  }, []);
  const invalidateContext = useCallback(() => {
    onContextInvalidatedRef.current?.();
  }, []);
  const clearCollected = useCallback(() => {
    collectRef.current?.abort(); collectRef.current = null; collectSeq.current += 1;
    setCollected(prev => prev.length === 0 ? prev : []);
    setCollecting(false); setCollectError(null);
  }, []);
  const clearFleet = useCallback(() => {
    requestSeq.current += 1; pendingReselectRef.current = null; restoreSelectionRef.current = null; resultsSnapshotRef.current = null; cancelReselect();
    setPage(null); setChecked([]); setSelectedRow(null); setHighlightedId(null); setExplicit(false); setConflict(false);
    clearCollected();
  }, [cancelReselect, clearCollected]);
  const revalidateSession = useCallback((force = false) => {
    const now = Date.now();
    const last = refreshGuard.get(inventory);
    if (!force && last !== undefined && last.scopeRevision === session.scopeRevision && now >= last.at && now - last.at < REFRESH_GUARD_MS) return;
    refreshGuard.set(inventory, { scopeRevision: session.scopeRevision, at: now });
    refreshRef.current();
  }, [inventory, session.scopeRevision]);
  const handleAccessFailure = useCallback(() => { invalidateContext(); clearFleet(); setError("access"); revalidateSession(); }, [clearFleet, invalidateContext, revalidateSession]);
  const handleStaleSession = useCallback(() => { invalidateContext(); clearFleet(); setError("scope"); revalidateSession(); }, [clearFleet, invalidateContext, revalidateSession]);

  const clearInspector = useCallback(() => { dismissedRef.current = true; openerRef.current = null; setSelectedRow(null); setExplicit(false); }, []);
  const resetForPage = useCallback(() => {
    setPage(null); setChecked([]); setSelectedRow(null); setHighlightedId(null); setExplicit(false);
    pendingReselectRef.current = null; restoreSelectionRef.current = null; resultsSnapshotRef.current = null; setConflict(false);
  }, []);
  const resetCursor = useCallback(() => { resetForPage(); skipNextListEffectRef.current = false; cancelReselect(); setCursor(null); setCursorStack([]); }, [resetForPage, cancelReselect]);
  const resetExpiredCursor = useCallback(() => {
    if (cursor === null) return;
    skipNextListEffectRef.current = true;
    setCursor(null);
    setCursorStack([]);
  }, [cursor]);
  const closeInspector = useCallback(() => {
    const opener = openerRef.current;
    const focusId = highlightedId;
    clearInspector();
    if (opener && opener.isConnected && rootRef.current?.contains(opener) === true && panelRef.current?.contains(opener) !== true) {
      opener.focus({ preventScroll: true });
    } else if (focusId) {
      focusRow(rootRef.current, focusId);
    }
  }, [clearInspector, highlightedId]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 1000px)");
    const sync = () => setNarrow(mq.matches);
    sync(); mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => () => cancelReselect(), [cancelReselect]);

  useEffect(() => {
    if (previousScopeRevisionRef.current === session.scopeRevision) return;
    previousScopeRevisionRef.current = session.scopeRevision;
    pendingReselectRef.current = null;
    restoreSelectionRef.current = null;
    resultsSnapshotRef.current = null;
    setHighlightedId(null);
  }, [session.scopeRevision]);

  useEffect(() => {
    cancelReselect();
    if (!canList) {
      skipNextListEffectRef.current = false;
      invalidateContext();
      setLoading(false); setPage(null); setError(null); setChecked([]); setSelectedRow(null); setHighlightedId(null); setExplicit(false);
      pendingReselectRef.current = null; restoreSelectionRef.current = null; resultsSnapshotRef.current = null;
      return;
    }
    if (skipNextListEffectRef.current) {
      skipNextListEffectRef.current = false;
      setLoading(false);
      return;
    }
    const controller = new AbortController(), seq = ++requestSeq.current;
    let active = true;
    setLoading(true); setError(null); setPage(null); setChecked([]); setSelectedRow(null); setExplicit(false);
    (async () => {
      try {
        const support = attentionSupportRef.current;
        const requestFilters = queryFiltersFor(filters, support);
        let res = await inventory.listClients(clientQuery(requestFilters, cursor, DEFAULT_PAGE_SIZE), { scopeRevision: session.scopeRevision, signal: controller.signal });
        if (!active || seq !== requestSeq.current || controller.signal.aborted) return;
        if (!res.ok && res.error.status === 400 && res.error.code === "invalid-query" &&
            requestFilters.attention != null && cursor === null && support !== "unsupported") {
          const fallback = await inventory.listClients(
            clientQuery({ ...requestFilters, attention: null }, null, DEFAULT_PAGE_SIZE),
            { scopeRevision: session.scopeRevision, signal: controller.signal },
          );
          if (!active || seq !== requestSeq.current || controller.signal.aborted) return;
          res = fallback;
          if (fallback.ok) {
            updateAttentionSupport("unsupported");
          }
        }
        if (!res.ok) {
          const status = res.error.status;
          if (status === 401) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("access"); return; }
          if (status === 403) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("access"); return; }
          if (isExpiredCursorError(res.error) || (cursor !== null && status === 400 && res.error.code === "invalid-query")) { resetExpiredCursor(); clearFleet(); setError("load"); return; }
          if (errorStatus(res.error) === 409 || isScopeError(res.error)) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("scope"); return; }
          clearFleet(); setError("load"); return;
        }
        if (res.data.scopeRevision !== session.scopeRevision) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("scope"); return; }
        const supported = hasAttentionMetadata(res.data);
        if (requestFilters.attention != null) updateAttentionSupport(supported ? "supported" : "unsupported");
        const restoredSelection = restoreSelectionRef.current;
        if (restoredSelection) {
          restoreSelectionRef.current = null;
          const match = res.data.items.find(row => row.id === restoredSelection.id && rowGeneration(row) === restoredSelection.generation);
          if (match) {
            dismissedRef.current = false;
            setHighlightedId(match.id);
            setExplicit(false);
            if (!narrowRef.current) setSelectedRow(match);
          }
        }
        setPage(res.data);
      } catch {
        if (active && seq === requestSeq.current && !controller.signal.aborted) { clearFleet(); setError("load"); }
      } finally { if (active) setLoading(false); }
    })();
    return () => { active = false; controller.abort(); };
  }, [canList, inventory, filters, cursor, session.scopeRevision, session.syncedAt, reloadTick, clearFleet, cancelReselect, revalidateSession, updateAttentionSupport, resetExpiredCursor, invalidateContext]);

  useEffect(() => {
    clearCollected();
    return () => { collectRef.current?.abort(); collectRef.current = null; collectSeq.current += 1; };
  }, [clearCollected, inventory, filters, cursor, session.scopeRevision, session.syncedAt, reloadTick, canList]);

  useEffect(() => {
    if (!page) return;
    setChecked(prev => { const ids = new Set(page.items.map(row => row.id)); const next = prev.filter(id => ids.has(id)); return next.length === prev.length ? prev : next; });
  }, [page]);

  useEffect(() => {
    if (!page) return;
    const pending = pendingReselectRef.current;
    if (pending) {
      pendingReselectRef.current = null;
      const match = page.items.find(row => row.id === pending.id);
      if (match) {
        dismissedRef.current = false;
        setSelectedRow(match);
        setExplicit(pending.explicit);
        setHighlightedId(match.id);
      } else {
        dismissedRef.current = true;
        setSelectedRow(null);
        setExplicit(false);
        setHighlightedId(null);
      }
      return;
    }
    if (selectedId) {
      const match = page.items.find(row => row.id === selectedId);
      if (!match) {
        setSelectedRow(null);
        setExplicit(false);
        setHighlightedId(current => current === selectedId ? null : current);
        return;
      }
      if (match !== selectedRow) {
        setSelectedRow(match);
        if (explicit && selectedRow !== null && rowSignature(match) !== rowSignature(selectedRow)) setSelectionRevision(value => value + 1);
      }
      if (highlightedId !== match.id) setHighlightedId(match.id);
      return;
    }
    if (highlightedId) {
      const match = page.items.find(row => row.id === highlightedId);
      if (!match) { setHighlightedId(null); return; }
      if (!narrow && !dismissedRef.current) {
        setSelectedRow(match);
        setExplicit(false);
      }
      return;
    }
    if (!narrow && !dismissedRef.current && page.items.length > 0) {
      const first = page.items[0]!;
      setSelectedRow(first);
      setHighlightedId(first.id);
      setExplicit(false);
    }
  }, [page, narrow, selectedId, selectedRow, highlightedId, explicit]);

  useEffect(() => {
    const snapshot = resultsSnapshotRef.current;
    if (!snapshot) return;
    const query = filterSignature(filters);
    if (view !== "grid" || narrow || !scrollMatches(snapshot, view, cursor, cursorStack, query, session.scopeRevision)) {
      resultsSnapshotRef.current = null;
      return;
    }
    const apply = (settle: boolean) => {
      if (resultsSnapshotRef.current !== snapshot) return;
      const results = rootRef.current?.querySelector<HTMLElement>(".rc-device-results");
      if (results) results.scrollTop = snapshot.top;
      if (settle && selectedId === null) resultsSnapshotRef.current = null;
    };
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      apply(true);
      return;
    }
    apply(false);
    let inner = 0;
    const outer = window.requestAnimationFrame(() => {
      inner = window.requestAnimationFrame(() => apply(true));
    });
    return () => {
      window.cancelAnimationFrame(outer);
      window.cancelAnimationFrame(inner);
    };
  }, [selectedId, narrow, view, cursor, cursorStack, filters, session.scopeRevision]);

  useEffect(() => {
    const report = onContextRef.current;
    if (!report || !canList) return;
    const validPage = page && page.scopeRevision === session.scopeRevision ? page : null;
    if (!validPage && !error) return;
    if (restoreSelectionRef.current !== null) return;
    if (error === "access" || error === "scope") return;
    const selectionId = highlightedId ?? selectedRow?.id ?? null;
    const selectedItem = selectionId !== null ? (validPage?.items.find(item => item.id === selectionId) ?? null) : null;
    report({
      filters: { ...filters, sort: { ...filters.sort } },
      view,
      hiddenColumns: [...hiddenColumns],
      cursor,
      cursorStack: [...cursorStack],
      selected: selectedItem ? { id: selectedItem.id, generation: rowGeneration(selectedItem) } : null,
      attentionSupport,
    });
  }, [canList, error, page, selectedRow, highlightedId, filters, view, hiddenColumns, cursor, cursorStack, session.scopeRevision, attentionSupport]);

  useEffect(() => {
    if (searchRequest <= 0) {
      if (searchSeenRef.current !== 0) searchSeenRef.current = 0;
      return;
    }
    if (searchSeenRef.current === searchRequest) return;
    searchSeenRef.current = searchRequest;
    if (narrow && explicit) clearInspector();
    cancelReselect();
    requestSeq.current += 1;
    resetCursor();
    clearCollected();
    const attention = attentionSupportRef.current === "unsupported" ? null : "summary";
    setFilters(prev => ({ ...prev, attention, status: null, versionState: null }));
  }, [searchRequest, narrow, explicit, clearInspector, cancelReselect, resetCursor, clearCollected]);

  useEffect(() => {
    if (!narrow || !selectedId || !explicit) return;
    const panel = panelRef.current; if (!panel) return;
    if (!openerRef.current || !openerRef.current.isConnected) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && rootRef.current?.contains(active)) {
        const owner = active.closest<HTMLElement>("[data-device-id]");
        const ownerId = owner?.getAttribute("data-device-id") ?? null;
        openerRef.current = ownerId === null || ownerId === selectedId ? active : null;
      } else {
        openerRef.current = null;
      }
    }
    const items = () => Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
    (items()[0] ?? panel).focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeInspector(); return; }
      if (event.key !== "Tab") return;
      const list = items(); if (list.length === 0) { event.preventDefault(); panel.focus(); return; }
      const first = list[0]!, last = list[list.length - 1]!, active = document.activeElement;
      if (!panel.contains(active) || (event.shiftKey ? active === first : active === last)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow, selectedId, explicit, closeInspector]);

  const applyFilters = (next: ClientFilters) => {
    cancelReselect();
    resultsSnapshotRef.current = null;
    if (filtersEqual(filters, next)) { skipNextListEffectRef.current = false; setConflict(false); setReloadTick(value => value + 1); return; }
    resetCursor(); setFilters(next);
  };
  const goNext = () => { const next = page?.nextCursor; if (!next || loading || next === cursor || cursorStack.includes(next)) return; cancelReselect(); resetForPage(); setCursorStack(stack => [...stack, cursor]); setCursor(next); };
  const goPrev = () => { if (loading || cursorStack.length === 0) return; cancelReselect(); resetForPage(); setCursor(cursorStack[cursorStack.length - 1]!); setCursorStack(cursorStack.slice(0, -1)); };
  const refreshCurrentPage = () => {
    if (!canList) return;
    reselectRef.current?.abort();
    const controller = new AbortController();
    const seq = ++reselectSeq.current;
    reselectRef.current = controller;
    requestSeq.current += 1;
    const previous = page;
    (async () => {
      try {
        const support = attentionSupportRef.current;
        const requestFilters = queryFiltersFor(filters, support);
        let res = await inventory.listClients(clientQuery(requestFilters, cursor, DEFAULT_PAGE_SIZE), { scopeRevision: session.scopeRevision, signal: controller.signal });
        if (seq !== reselectSeq.current || controller.signal.aborted) return;
        if (!res.ok && res.error.status === 400 && res.error.code === "invalid-query" &&
            requestFilters.attention != null && cursor === null && support !== "unsupported") {
          const fallback = await inventory.listClients(
            clientQuery({ ...requestFilters, attention: null }, null, DEFAULT_PAGE_SIZE),
            { scopeRevision: session.scopeRevision, signal: controller.signal },
          );
          if (seq !== reselectSeq.current || controller.signal.aborted) return;
          res = fallback;
          if (fallback.ok) updateAttentionSupport("unsupported");
        }
        if (seq !== reselectSeq.current || controller.signal.aborted) return;
        if (!res.ok) {
          const status = res.error.status;
          if (status === 401) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("access"); return; }
          if (status === 403) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("access"); return; }
          if (isExpiredCursorError(res.error) || (cursor !== null && status === 400 && res.error.code === "invalid-query")) { resetExpiredCursor(); clearFleet(); setError("load"); return; }
          if (errorStatus(res.error) === 409 || isScopeError(res.error)) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("scope"); return; }
          clearFleet(); setError("load"); return;
        }
        if (res.data.scopeRevision !== session.scopeRevision) { invalidateContext(); resetExpiredCursor(); clearFleet(); revalidateSession(); setError("scope"); return; }
        const supported = hasAttentionMetadata(res.data);
        if (requestFilters.attention != null) updateAttentionSupport(supported ? "supported" : "unsupported");
        const nextPage = res.data;
        if (previous) {
          const previousById = new Map(previous.items.map(item => [item.id, item]));
          const nextById = new Map(nextPage.items.map(item => [item.id, item]));
          setChecked(prev => {
            const kept = prev.filter(id => {
              const before = previousById.get(id);
              const after = nextById.get(id);
              return before !== undefined && after !== undefined && rowSignature(before) === rowSignature(after);
            });
            return kept.length === prev.length ? prev : kept;
          });
        }
        clearCollected();
        setError(null);
        setPage(nextPage);
      } catch {
        if (seq === reselectSeq.current && !controller.signal.aborted) { clearFleet(); setError("load"); }
      } finally {
        if (reselectRef.current === controller) reselectRef.current = null;
      }
    })();
  };
  const selectRow = (row: DeviceRow) => {
    const loaded = page?.items.find(item => item.id === row.id) ?? row;
    const reselecting = selectedId === loaded.id;
    if (!narrow && view === "grid") {
      const results = rootRef.current?.querySelector<HTMLElement>(".rc-device-results");
      resultsSnapshotRef.current = results ? {
        top: results.scrollTop,
        view,
        cursor,
        cursorStack: [...cursorStack],
        query: filterSignature(filters),
        scopeRevision: session.scopeRevision,
      } : null;
    } else {
      resultsSnapshotRef.current = null;
    }
    dismissedRef.current = false; pendingReselectRef.current = null; setConflict(false);
    if (document.activeElement instanceof HTMLElement && rootRef.current?.contains(document.activeElement)) {
      const owner = document.activeElement.closest<HTMLElement>("[data-device-id]");
      const ownerId = owner?.getAttribute("data-device-id") ?? null;
      openerRef.current = ownerId === null || ownerId === loaded.id ? document.activeElement : null;
    }
    setSelectedRow(loaded); setSelectionRevision(value => value + 1); setHighlightedId(loaded.id); setExplicit(true);
    if (reselecting) refreshCurrentPage();
    else cancelReselect();
  };
  const retry = () => { skipNextListEffectRef.current = false; resultsSnapshotRef.current = null; if (cursor !== null) resetCursor(); setReloadTick(value => value + 1); };
  const refreshSession = () => {
    skipNextListEffectRef.current = false; resultsSnapshotRef.current = null;
    if (cursor !== null) resetCursor();
    pendingReselectRef.current = null; setConflict(false); revalidateSession(true); setReloadTick(value => value + 1);
  };
  const changed = useCallback((rowId: string, wasExplicit: boolean, isConflict?: boolean) => {
    pendingReselectRef.current = { id: rowId, explicit: wasExplicit };
    resultsSnapshotRef.current = null;
    cancelReselect();
    setCursor(null);
    setCursorStack([]);
    setChecked([]);
    clearCollected();
    setConflict(isConflict === true);
    setReloadTick(value => value + 1);
  }, [clearCollected, cancelReselect]);
  const selectAllFiltered = async () => {
    if (!bulkReady || !page || collecting) return;
    const scopeAtStart = scopeRevisionRef.current;
    if (page.scopeRevision !== scopeAtStart) { invalidateContext(); clearFleet(); setError("scope"); revalidateSession(); return; }
    if (page.total > MAX_COLLECTED) { setCollectError("limit"); return; }
    clearCollected();
    const controller = new AbortController();
    collectRef.current = controller;
    const seq = ++collectSeq.current;
    setCollecting(true); setCollectError(null);
    try {
      const res = await collectSelection(inventory, queryFiltersFor(filters, attentionSupportRef.current), { scopeRevision: scopeAtStart, signal: controller.signal }, page);
      if (controller.signal.aborted || seq !== collectSeq.current) return;
      if (!res.ok) {
        const status = errorStatus(res.error);
        if (status === 401) { invalidateContext(); clearFleet(); setError("access"); revalidateSession(); return; }
        if (status === 403) { invalidateContext(); clearFleet(); setError("access"); revalidateSession(); return; }
        if (status === 409 || isScopeError(res.error)) { invalidateContext(); clearFleet(); setError("scope"); revalidateSession(); return; }
        setCollectError("load"); return;
      }
      if (page.scopeRevision !== scopeRevisionRef.current) { invalidateContext(); clearFleet(); setError("scope"); revalidateSession(); return; }
      const rows = res.data;
      if (rows.length > MAX_COLLECTED) { setCollectError("limit"); return; }
      if (rows.length === 0 || rows.length !== page.total) { setCollectError("count"); return; }
      if (!rows.every(hasEditVersion)) { setCollectError("version"); return; }
      const resultById = new Map<string, DeviceRow>();
      for (const row of rows) {
        const collectedRow = resultById.get(row.id);
        if (collectedRow !== undefined || !hasEditVersion(row)) { setCollectError("conflict"); return; }
        resultById.set(row.id, row);
      }
      const pageIds = new Set<string>();
      for (const item of page.items) {
        if (pageIds.has(item.id)) { setCollectError("conflict"); return; }
        pageIds.add(item.id);
        const collectedRow = resultById.get(item.id);
        if (collectedRow === undefined || !hasEditVersion(item) || editVersionOf(collectedRow) !== editVersionOf(item)) {
          setCollectError("conflict");
          return;
        }
      }
      const nextChecked = page.items.map(item => item.id);
      setCollected([...rows]);
      setChecked(nextChecked);
    } catch {
      if (controller.signal.aborted || seq !== collectSeq.current) return;
      setCollectError("load");
    } finally {
      if (collectRef.current === controller) collectRef.current = null;
      if (seq === collectSeq.current) setCollecting(false);
    }
  };
  const checkedRows = page ? page.items.filter(row => checked.includes(row.id)) : [];
  const bulkRows = collected.length > 0 ? collected : checkedRows;
  const bulkReady = admin && session.bulkPreflightSupported === true && typeof inventory.previewPreflight === "function";
  const errorText = error === "access" ? (ko ? "접근이 거부되었습니다. 세션을 새로고침하세요." : "Access denied. Refresh your session.") : error === "scope" ? (ko ? "세션이 변경되었습니다. 세션을 새로고침하세요." : "Session changed. Refresh your session.") : ko ? "목록을 불러오지 못했습니다." : "Could not load clients.";
  const collectErrorText = collectError === "limit" ? (ko ? "한 번에 최대 120개까지만 선택할 수 있습니다." : "You can select at most 120 filtered devices at once.")
    : collectError === "version" ? (ko ? "일부 장치에 변경 버전이 없어 선택할 수 없습니다." : "Some filtered devices have no edit version.")
    : collectError === "count" ? (ko ? "수집한 장치 수가 필터 결과 수와 일치하지 않습니다." : "Collected devices did not match the filtered total.")
    : collectError === "load" ? (ko ? "필터 결과를 선택하지 못했습니다." : "Could not select filtered results.")
    : collectError === "conflict" ? (ko ? "선택한 장치 정보가 최신 목록과 일치하지 않습니다. 새로고침 후 다시 시도하세요." : "Selected devices do not match the latest list. Refresh and try again.") : null;
  const conflictText = ko ? "변경 내용이 다른 변경과 충돌했습니다. 최신 상태를 다시 불러왔습니다." : "The change conflicted with another update. The latest state was reloaded.";
  const inspectorLabel = ko ? "장치 세부 정보" : "Device details";
  const inspector = selectedRow ? <Inspector key={`${selectedRow.id}:${reloadTick}:${selectionRevision}`} session={session} inventory={inventory} ko={ko} onRefresh={handleAccessFailure} admin={admin} row={selectedRow} onClose={closeInspector} onChanged={(conflict) => changed(selectedRow.id, explicit, conflict)} /> : null;

  return (
    <div className={`rc-fleet${!narrow && selectedRow ? " has-inspector" : ""}${narrow ? " is-narrow" : ""}`} ref={rootRef} role="region" aria-label={ko ? "클라이언트" : "Clients"}>
      <div className="rc-fleet-main">
        <div className="rc-fleet-toolbar"><FleetTools session={session} ko={ko} page={page} filters={filters} onFilters={applyFilters} view={view} onView={setView} hiddenColumns={hiddenColumns} onColumns={setHiddenColumns} searchRequest={searchRequest} attentionSupport={attentionSupport} /></div>
        {conflict && <div className="rc-fleet-conflict" role="status">{conflictText}</div>}
        {(checked.length > 0 || collected.length > 0) && (
          <div className="rc-fleet-bulk" role="region" aria-label={ko ? "선택한 클라이언트 일괄 작업" : "Bulk actions for selected clients"}>
            {collected.length > 0 ? (
              <>
                <span className="rc-fleet-selected">{ko ? `필터 결과 ${collected.length}개 선택` : `${collected.length} selected across filtered results`}</span>
                {checked.length > 0 && <span className="rc-fleet-page-selected">{ko ? `현재 페이지 ${checked.length}개 선택` : `${checked.length} selected on this page`}</span>}
                <button type="button" onClick={() => { clearCollected(); setChecked([]); }}>{ko ? "선택 지우기" : "Clear selection"}</button>
              </>
            ) : (
              <span className="rc-fleet-selected">{ko ? `${checked.length}개 선택` : `${checked.length} selected`}</span>
            )}
            {bulkReady && page && collected.length === 0 && (
              <button type="button" onClick={selectAllFiltered} disabled={collecting}>{collecting ? (ko ? "선택 중…" : "Selecting…") : (ko ? "필터 결과 전체 선택" : "Select all filtered results")}</button>
            )}
            {collectErrorText && <span role="status">{collectErrorText}</span>}
            {collectError === "conflict" && <button type="button" onClick={refreshSession} disabled={collecting}>{ko ? "새로고침" : "Refresh"}</button>}
            {bulkReady && bulkRows.length > 0 ? <BulkPreflight rows={bulkRows} inventory={inventory} scopeRevision={session.scopeRevision} onAccessError={handleAccessFailure} onStale={handleStaleSession} /> : parseSessionDuty(session).kind === "none" ? <a href="#/manage/clients">{ko ? "고급 일괄 작업" : "Advanced bulk actions"}</a> : null}
            {admin && bulkRows.length > 0 && (
              <BulkRecheck
                key={`${session.scopeRevision}:${bulkRows.map(row => `${row.id}:${String((row as unknown as { editVersion?: unknown }).editVersion ?? "")}`).join("|")}`}
                rows={bulkRows}
                ko={ko}
                scopeRevision={session.scopeRevision}
                onAccessError={handleAccessFailure}
                onStale={handleStaleSession}
              />
            )}
          </div>
        )}
        <div className="rc-fleet-stage" aria-busy={loading}>
          {!canList ? <div className="rc-fleet-state" role="status">{ko ? "클라이언트 접근 권한이 없습니다." : "No client access."}</div> : loading && !page ? <div className="rc-fleet-state" role="status">{ko ? "불러오는 중…" : "Loading…"}</div> : error && !page ? <div className="rc-fleet-state" role="alert"><span>{errorText}</span>{error === "access" || error === "scope" ? <button type="button" onClick={refreshSession}>{ko ? "세션 새로고침" : "Refresh session"}</button> : <button type="button" onClick={retry}>{ko ? "다시 시도" : "Retry"}</button>}</div> : page ? <FleetTable ko={ko} page={page} filters={filters} onFilters={applyFilters} view={view} hiddenColumns={hiddenColumns} selectedId={highlightedId} onSelect={selectRow} checked={checked} onChecked={ids => { clearCollected(); setChecked(ids); }} /> : null}
        </div>
        {canList && (
          <footer className="rc-fleet-pager">
            <span className="rc-fleet-count">{page ? (ko ? `총 ${page.total}개` : `${page.total} total`) : ""}</span>
            <div className="rc-fleet-pager-controls">
              <button type="button" onClick={goPrev} disabled={loading || !page || cursorStack.length === 0} aria-label={ko ? "이전 페이지" : "Previous page"}>{ko ? "이전" : "Prev"}</button>
              <span className="rc-fleet-page">{page ? (ko ? `${cursorStack.length + 1} 페이지` : `Page ${cursorStack.length + 1}`) : ""}</span>
              <button type="button" onClick={goNext} disabled={loading || !page || !page.nextCursor} aria-label={ko ? "다음 페이지" : "Next page"}>{ko ? "다음" : "Next"}</button>
            </div>
          </footer>
        )}
      </div>
      {selectedRow && !narrow && <aside className="rc-fleet-inspector" aria-label={inspectorLabel}>{inspector}</aside>}
      {selectedRow && narrow && explicit && <div className="rc-fleet-overlay" onMouseDown={event => { if (event.target === event.currentTarget) closeInspector(); }}><div className="rc-fleet-inspector rc-fleet-overlay-panel" role="dialog" aria-modal="true" aria-label={inspectorLabel} ref={panelRef} tabIndex={-1}>{inspector}</div></div>}
    </div>
  );
}
