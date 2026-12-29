import type { ManagementSession } from "./contracts.ts";

export function canOpenSoftwarePreview(account: ManagementSession | null, revision: string | null | undefined): boolean {
  return typeof revision === "string" && /^[0-9a-f]{32}$/.test(revision) &&
    account?.softwarePreviewSupported === true && account.principal.role === "admin" &&
    account.permissions.clients === true && account.permissions.organization === true;
}
