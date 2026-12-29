import type { RetiredPage, RetiredQuery, RetiredRecoveryState } from "./contracts.ts";

type RetiredFilters = Omit<RetiredQuery, "cursor">;

export function canDrillRetired(filters: RetiredFilters, draft: RetiredFilters | null): boolean {
  return draft !== null &&
    filters.recovery === true && filters.recoverySites === true &&
    filters.q === draft.q &&
    filters.site === draft.site &&
    filters.retiredFrom === draft.retiredFrom &&
    filters.retiredTo === draft.retiredTo &&
    filters.generation === draft.generation &&
    filters.recovery === draft.recovery &&
    filters.recoveryState === draft.recoveryState &&
    filters.recoverySites === draft.recoverySites;
}

export function retiredDrill(
  filters: RetiredFilters,
  draft: RetiredFilters | null,
  rows: NonNullable<RetiredPage["recoverySites"]>,
  siteId: string,
  state: RetiredRecoveryState,
): RetiredFilters | null {
  if (!canDrillRetired(filters, draft) || (filters.site !== null && filters.site !== siteId)) return null;
  const row = rows.find(row => row.siteId === siteId);
  if (!row || !(row[state] > 0)) return null;
  return { ...filters, site: siteId, recoveryState: state };
}
