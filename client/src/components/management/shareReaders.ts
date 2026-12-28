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
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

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
    { role: "viewer", member: null, siteId, team: teamId },
    cursors,
    signal,
  );
  if (!result.ok) return result;

  const team = result.data.teams?.find(option => option.id === teamId);
  return team && team.label === teamLabel ? result : UNAVAILABLE;
}
