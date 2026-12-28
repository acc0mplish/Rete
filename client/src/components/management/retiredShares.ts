import type { Inventory, InventoryError, ManagementSession, RetiredInstallation } from "./contracts.ts";
import { readTeamBookAudit } from "./TeamBookAudit.tsx";

interface Props {
  readonly inventory: Pick<Inventory, "listTeamBookAudit">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly row: RetiredInstallation;
}

const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export async function readRetiredShares(
  { inventory, session, onAccessError, row }: Props,
  signal: AbortSignal,
) {
  const { id: device, generation, siteId: site } = row;
  if (signal.aborted || session.principal.role !== "admin" || !session.permissions.organization ||
      typeof inventory.listTeamBookAudit !== "function" ||
      typeof device !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(device) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      typeof site !== "string" || !site.trim() || !session.scope.sites.some(entry => entry.id === site)) {
    return UNAVAILABLE;
  }

  return readTeamBookAudit({ inventory, session, onAccessError },
    { device, generation, site, team: null, action: null }, [null], signal);
}
