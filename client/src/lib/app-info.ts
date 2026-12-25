// P8 app-info attribution helper: display values come from the Rust AppInfo
// single source, independent of current or future white-label branding.
import type { AppInfo } from "./api.ts";
import { brandDisplayName } from "./branding.ts";
import { entitlementView, type EntitlementView } from "./entitlement.ts";
import type { ModuleMsgKey } from "./module-i18n.ts";

export const FALLBACK_PRODUCT_NAME = "Airhand";
export const MISSING_ATTRIBUTION = "—";

export type AppInfoIdentifier =
  | "bundleId"
  | "applicationId"
  | "dataPath"
  | "serviceIdentifier"
  | "virtualDeviceIdentifier";

export interface AppInfoIdentifierEntry {
  id: AppInfoIdentifier;
  labelKey: ModuleMsgKey;
  value: string;
}

export interface AppInfoView {
  productName: string;
  manufacturer: string;
  mitCopyright: string;
  mitLicenseNotice: string;
  brandId: string | null;
  defaultServer: string | null;
  entitlement: EntitlementView;
  identifiers: readonly AppInfoIdentifierEntry[];
}

const IDENTIFIERS: readonly { id: AppInfoIdentifier; labelKey: ModuleMsgKey }[] = [
  { id: "bundleId", labelKey: "about.identifier.bundleId" },
  { id: "applicationId", labelKey: "about.identifier.applicationId" },
  { id: "dataPath", labelKey: "about.identifier.dataPath" },
  { id: "serviceIdentifier", labelKey: "about.identifier.serviceIdentifier" },
  { id: "virtualDeviceIdentifier", labelKey: "about.identifier.virtualDeviceIdentifier" },
];

function present(value: string | null | undefined, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

/** Presentation model for the app-info screen; branding never removes attribution rows. */
export function appInfoView(app: Partial<AppInfo> | null | undefined): AppInfoView {
  return {
    productName: present(app?.productName, brandDisplayName(FALLBACK_PRODUCT_NAME)),
    manufacturer: present(app?.manufacturer, MISSING_ATTRIBUTION),
    mitCopyright: present(app?.mitCopyright, MISSING_ATTRIBUTION),
    mitLicenseNotice: present(app?.mitLicenseNotice, MISSING_ATTRIBUTION),
    brandId: app?.brandId ?? null,
    defaultServer: app?.defaultServer ?? null,
    entitlement: entitlementView(app),
    identifiers: IDENTIFIERS.map(({ id, labelKey }) => ({
      id,
      labelKey,
      value: present(app?.[id], MISSING_ATTRIBUTION),
    })),
  };
}
