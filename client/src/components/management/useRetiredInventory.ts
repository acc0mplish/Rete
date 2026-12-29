import { useCallback, useState } from "react";
import { validRetiredDates, validRetiredPage } from "../../../management/retired.ts";
import type {
  Inventory, InventoryError, InventoryResult, ManagementSession, RetiredPage, RetiredQuery,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

export type RetiredReader = Pick<Inventory, "listRetired">;

const RETIRED_PAGE_SIZE = 20;
type RetiredFilters = Omit<RetiredQuery, "cursor">;
type RecoveryState = RetiredQuery["recoveryState"];
const EMPTY_FILTERS: RetiredFilters = { q: "", site: null };
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function canReadRetiredRecovery(session: ManagementSession) {
  return session.fieldRecoverySupported === true &&
    session.principal.role === "admin" && session.permissions.organization === true;
}

export function validRetiredGeneration(generation: string) {
  return generation === "" || (
    !generation.startsWith("0") && !/[^0-9]/.test(generation) &&
    Number.isSafeInteger(Number(generation))
  );
}

function validRecoveryState(state: RecoveryState) {
  return state === "pending" || state === "confirmed" || state === "unknown";
}

export function buildRetiredFilters(
  q: string, site: string, retiredFrom: string, retiredTo: string, generation = "", recovery?: true,
  recoveryState?: RecoveryState, recoverySites?: true,
) {
  if (!validRetiredGeneration(generation) || (recovery !== undefined && recovery !== true)) return null;
  if (recoveryState !== undefined && (recovery !== true || !validRecoveryState(recoveryState))) return null;
  if (recoverySites !== undefined && (recovery !== true || recoverySites !== true)) return null;
  const filters: RetiredFilters = {
    q,
    site: site || null,
    ...(retiredFrom === "" ? {} : { retiredFrom }),
    ...(retiredTo === "" ? {} : { retiredTo }),
    ...(generation === "" ? {} : { generation: Number(generation) }),
    ...(recovery === true ? { recovery } : {}),
    ...(recoveryState === undefined ? {} : { recoveryState }),
    ...(recoverySites === true ? { recoverySites } : {}),
  };
  return validRetiredDates(filters) ? filters : null;
}

export function scopeRetiredPage(
  page: RetiredPage,
  session: ManagementSession,
  cursors: readonly (string | null)[] = [null],
  generation?: number,
  recovery?: true,
  recoveryState?: RecoveryState,
  recoverySites?: true,
): InventoryResult<RetiredPage> {
  if (recoverySites === undefined && "recoverySites" in page) return UNAVAILABLE;
  if (recoverySites !== undefined && (recoverySites !== true || recovery !== true)) return UNAVAILABLE;
  if (recoveryState === undefined && "recoveryState" in page) return UNAVAILABLE;
  if (recoveryState !== undefined &&
    (recovery !== true || !validRecoveryState(recoveryState) || page.recoveryState !== recoveryState)) {
    return UNAVAILABLE;
  }
  if (recovery === true) {
    if (page.recovery !== true || page.items.some(({ recoveryAtRetirement }) =>
      !validRecoveryState(recoveryAtRetirement) ||
      (recoveryState !== undefined && recoveryAtRetirement !== recoveryState))) return UNAVAILABLE;
  } else if (recovery !== undefined || "recovery" in page ||
    page.items.some(row => "recoveryAtRetirement" in row)) return UNAVAILABLE;

  if (page.generation !== generation ||
      (generation !== undefined && page.items.some(row => row.generation !== generation))) {
    return UNAVAILABLE;
  }
  const remaining = page.total - (cursors.length - 1) * RETIRED_PAGE_SIZE;
  if (!Number.isSafeInteger(page.total) || cursors.length < 1 || remaining < 0 ||
      (remaining === 0 && cursors.length > 1) ||
      page.items.length !== Math.min(remaining, RETIRED_PAGE_SIZE)) return UNAVAILABLE;
  if (remaining > RETIRED_PAGE_SIZE) {
    if (!page.nextCursor?.trim() || cursors.includes(page.nextCursor)) return UNAVAILABLE;
  } else if (page.nextCursor !== null) return UNAVAILABLE;

  const allowed = new Set(session.scope.sites.map(site => site.id));
  if (page.scopeRevision !== session.scopeRevision || page.items.some(row => !allowed.has(row.siteId))) {
    return UNAVAILABLE;
  }
  if (recoverySites === true) {
    const cursor = cursors[cursors.length - 1] ?? null;
    if (!validRetiredPage(page, { q: "", site: null, cursor, generation, recovery, recoveryState, recoverySites }) ||
        !page.recoverySites?.every(row => allowed.has(row.siteId))) return UNAVAILABLE;
  }
  return {
    ok: true,
    data: {
      ...page,
      items: page.items.map(row => ({
        ...row,
        events: row.events.filter(event => allowed.has(event.siteId)),
      })),
    },
  };
}

export function useRetiredInventory(
  inventory: RetiredReader,
  session: ManagementSession,
  onAccessError: (error: InventoryError) => void,
) {
  const [request, setRequest] = useState({
    filters: EMPTY_FILTERS,
    cursors: [null] as readonly (string | null)[],
    version: 0,
  });
  const { filters, cursors, version } = request;
  const recoveryAllowed = canReadRetiredRecovery(session);
  const cursor = cursors[cursors.length - 1] ?? null;
  const read = useCallback(async (signal: AbortSignal) => {
    if (filters.recovery !== undefined && (filters.recovery !== true || !recoveryAllowed)) return UNAVAILABLE;
    const result = await inventory.listRetired?.({ ...filters, cursor }, {
      scopeRevision: session.scopeRevision,
      signal,
    });
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    return result?.ok
      ? scopeRetiredPage(
        result.data, session, cursors, filters.generation, filters.recovery, filters.recoveryState,
        filters.recoverySites,
      )
      : result ?? UNAVAILABLE;
  }, [inventory, session, filters, cursor, cursors, onAccessError, recoveryAllowed]);

  const state = useLoad(String(version), read);
  const failure = state.kind === "error" ? state.error : null;

  const page = state.kind === "ready" && !state.refreshing ? state.data : null;
  function apply(next: RetiredFilters) {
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
  return {
    page, failure, version, filters, apply, previous, next,
    pageNumber: cursors.length,
    reset: () => apply(EMPTY_FILTERS),
    first: () => apply(filters),
    retry: () => setRequest(current => ({ ...current, version: current.version + 1 })),
  };
}
