import type { AssetLookup, Inventory, ManagementSession, OnboardingItem } from "./contracts.ts";

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isRecheckableRow({ id, siteId, stage, generation }: OnboardingItem): boolean {
  if (!DEVICE_ID.test(id) || siteId.trim().length === 0) return false;
  if (stage === "planned") return generation === null;
  return (stage === "awaiting" || stage === "suspended") &&
    generation !== null && Number.isSafeInteger(generation) && generation > 0;
}

export function canRecheckRegistry(
  inventory: Pick<Inventory, "getAssetLookup">,
  session: ManagementSession,
  row: OnboardingItem,
): boolean {
  return typeof inventory.getAssetLookup === "function" &&
    session.principal.role === "admin" &&
    session.permissions.organization &&
    isRecheckableRow(row) &&
    session.scope.sites.some(site => site.id === row.siteId);
}

export function compareRegistry(
  row: OnboardingItem,
  { id, record }: AssetLookup,
): "invalid" | "unknown" | "changed" | "same" {
  if (!isRecheckableRow(row) || id !== row.id) return "invalid";
  if (record === null) return "unknown";
  if (record.siteId !== row.siteId) return "invalid";

  if (row.stage === "planned") return record.kind === "planned" ? "same" : "changed";
  if (record.kind !== "active" || record.generation !== row.generation) return "changed";
  if (row.stage === "suspended") return record.suspended ? "same" : "changed";
  return !record.suspended && record.lastReportAt === null ? "same" : "changed";
}
