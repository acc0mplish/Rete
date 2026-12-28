import type {
  Inventory, InventoryError, InventoryResult, ManagementSession, MemberScopePage, TeamBookPage,
} from "./contracts.ts";
import { readMemberScopes } from "./MemberScopes.tsx";

export type ShareReaderRow = TeamBookPage["items"][number];

export type ShareReaderProps = {
  inventory: Pick<Inventory, "listMemberScopes">;
  session: ManagementSession;
  onAccessError: (error: InventoryError) => void;
  row: ShareReaderRow;
};

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function validCoverage(page: MemberScopePage): boolean {
  if (!("coverage" in page)) return true;
  const { coverage } = page;
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)) return false;

  const keys = Reflect.ownKeys(coverage);
  if (keys.length !== 3 || !keys.includes("total") || !keys.includes("otherSites") ||
      !keys.includes("unassigned")) return false;

  const { total, otherSites, unassigned } = coverage;
  return [total, otherSites, unassigned].every(count => Number.isSafeInteger(count) && count >= 0) &&
    total === page.counts.viewer + otherSites + unassigned;
}

export function canReadShareViewers({ inventory, session, row }: ShareReaderProps): boolean {
  return session.principal.role === "admin" &&
    session.permissions.organization &&
    session.permissions.clients &&
    session.teamBookSupported === true &&
    typeof inventory.listMemberScopes === "function" &&
    row.siteId.trim() !== "" &&
    session.scope.sites.some(site => site.id === row.siteId) &&
    ID.test(row.id) &&
    ID.test(row.teamId) &&
    typeof row.grantId === "string" &&
    GRANT_ID.test(row.grantId) &&
    Number.isSafeInteger(row.generation) &&
    row.generation > 0;
}

export async function readShareViewers(
  props: ShareReaderProps,
  cursors: readonly (string | null)[],
  signal: AbortSignal,
): Promise<InventoryResult<MemberScopePage>> {
  if (signal.aborted || !canReadShareViewers(props)) return UNAVAILABLE;

  const { inventory, session, onAccessError, row } = props;
  const { id, generation, siteId, teamId, teamLabel } = row;
  const result = await readMemberScopes(
    {
      inventory, session, onAccessError,
      deviceReaders: { target: { device: id, generation, siteId }, onRefreshDetail: () => {} },
    },
    { role: "viewer", member: null, siteId, team: teamId, grant: row.grantId },
    cursors,
    signal,
  );
  if (!result.ok) return result;

  const team = result.data.teams?.find(option => option.id === teamId);
  return team && team.label === teamLabel && validCoverage(result.data) ? result : UNAVAILABLE;
}
