import { MAX_PAGE_SIZE, clientQuery } from "./contracts.ts";
import type {
  ClientFilters, DeviceRow, Inventory, InventoryError, InventoryResult, LiveInventoryRequest, ScopeRevision,
} from "./contracts.ts";

const MAX_PAGES = 20;
const INVALID_QUERY = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
const FORBIDDEN = { ok: false, error: { status: 403, code: "forbidden" } } as const;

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
): Promise<InventoryResult<readonly DeviceRow[]>> {
  const snapshot = { ...filters, sort: { ...filters.sort } };
  const { signal, scopeRevision } = request;
  const rows: DeviceRow[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let asOf: string | undefined;
  let total: number | undefined;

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
    if (snapshot.versionState != null && data.versionCounts === undefined) return INVALID_QUERY;
    if (page === 0) {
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
