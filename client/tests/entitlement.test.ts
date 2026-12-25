// Client ui.branding entitlement view and default-theme fallback path.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppInfo } from "../src/lib/api.ts";
import { appInfoView } from "../src/lib/app-info.ts";
import {
  DEFAULT_ABSENT_REASON,
  applyEntitlementThemeFallback,
  entitlementView,
  themeFallbackForState,
} from "../src/lib/entitlement.ts";
import { moduleText } from "../src/lib/module-i18n.ts";
import { moduleStrings } from "../src/locales/en.ts";
import { koModuleStrings } from "../src/locales/ko.ts";

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const baseApp = {
  version: "0.5.7",
  productName: "Airhand",
  manufacturer: "sqlpxc",
  mitCopyright: "Copyright (c) 2026 sqlpxc",
  mitLicenseNotice: "MIT",
  bundleId: "app.airhand.client",
  applicationId: "app.airhand.android",
  dataPath: "airhand",
  serviceIdentifier: "Airhand",
  virtualDeviceIdentifier: "airhand-virtual-display",
  brandId: null,
  defaultServer: null,
  server: "relay.example:4433",
  pinned: false,
  hostname: "desktop",
  lang: "en",
  configPath: null,
} satisfies AppInfo;

test("theme fallback matches the frozen valid/absent/expired mapping", () => {
  assert.deepEqual(themeFallbackForState("valid"), {
    theme: "branding",
    fallbackReason: null,
    defaultTheme: false,
  });
  assert.deepEqual(themeFallbackForState("absent"), {
    theme: "default",
    fallbackReason: "entitlement_required",
    defaultTheme: true,
  });
  assert.deepEqual(themeFallbackForState("expired"), {
    theme: "default",
    fallbackReason: "entitlement_expired",
    defaultTheme: true,
  });
});

test("missing or malformed entitlement payloads keep base default-theme behavior", () => {
  for (const app of [null, undefined, baseApp, { ...baseApp, entitlement: null }, { ...baseApp, entitlement: {} as never }]) {
    const view = entitlementView(app);
    assert.equal(view.state, "absent");
    assert.equal(view.theme, "default");
    assert.equal(view.fallbackReason, "entitlement_required");
    assert.equal(view.absentReason, DEFAULT_ABSENT_REASON);
    assert.equal(view.defaultTheme, true);
    assert.equal(view.cutsSession, false);
    assert.equal(view.cutsConnection, false);
    assert.equal(view.cutsOtherModules, false);
    assert.equal(view.statusKey, "module.ui_branding.entitlement.absent");
  }
  assert.equal(entitlementView({ ...baseApp, entitlement: { state: "bogus" as never } }).state, "absent");
  assert.equal(entitlementView({ ...baseApp, entitlement: { state: "bogus" as never } }).theme, "default");
});

test("valid entitlement selects branding and never cuts session or connection", () => {
  const app: AppInfo = {
    ...baseApp,
    entitlement: {
      state: "valid",
      theme: "branding",
      fallbackReason: null,
      absentReason: null,
      defaultTheme: false,
      cutsSession: true,
      cutsConnection: true,
      cutsOtherModules: true,
    },
  };
  const view = entitlementView(app);
  assert.equal(view.state, "valid");
  assert.equal(view.theme, "branding");
  assert.equal(view.fallbackReason, null);
  assert.equal(view.absentReason, null);
  assert.equal(view.defaultTheme, false);
  // Client mirrors the frozen contract, never cutting sessions or connections.
  assert.equal(view.cutsSession, false);
  assert.equal(view.cutsConnection, false);
  assert.equal(view.cutsOtherModules, false);
  assert.equal(view.statusKey, "module.ui_branding.entitlement.valid");
});

test("absent and expired entitlement select default theme with the matching fallback reason", () => {
  const absent = entitlementView({
    ...baseApp,
    entitlement: {
      state: "absent",
      theme: "default",
      fallbackReason: "entitlement_required",
      absentReason: "target_mismatch",
      defaultTheme: true,
      cutsSession: false,
      cutsConnection: false,
      cutsOtherModules: false,
    },
  });
  assert.equal(absent.state, "absent");
  assert.equal(absent.theme, "default");
  assert.equal(absent.fallbackReason, "entitlement_required");
  assert.equal(absent.absentReason, "target_mismatch");
  assert.equal(absent.defaultTheme, true);
  assert.equal(absent.statusKey, "module.ui_branding.entitlement.absent");

  const expired = entitlementView({
    ...baseApp,
    entitlement: {
      state: "expired",
      theme: "default",
      fallbackReason: "entitlement_expired",
      absentReason: null,
      defaultTheme: true,
      cutsSession: false,
      cutsConnection: false,
      cutsOtherModules: false,
    },
  });
  assert.equal(expired.state, "expired");
  assert.equal(expired.theme, "default");
  assert.equal(expired.fallbackReason, "entitlement_expired");
  assert.equal(expired.absentReason, null);
  assert.equal(expired.defaultTheme, true);
  assert.equal(expired.statusKey, "module.ui_branding.entitlement.expired");

  const blankAbsent = entitlementView({
    ...baseApp,
    entitlement: {
      state: "absent",
      theme: "default",
      fallbackReason: "entitlement_required",
      absentReason: "   ",
      defaultTheme: true,
      cutsSession: false,
      cutsConnection: false,
      cutsOtherModules: false,
    },
  });
  assert.equal(blankAbsent.absentReason, DEFAULT_ABSENT_REASON);
});

test("theme fallback attributes are exposed without touching light/dark theme", () => {
  const target = { dataset: {} as Record<string, string | undefined> };
  const expired = entitlementView({
    ...baseApp,
    entitlement: {
      state: "expired",
      theme: "default",
      fallbackReason: "entitlement_expired",
      absentReason: null,
      defaultTheme: true,
      cutsSession: false,
      cutsConnection: false,
      cutsOtherModules: false,
    },
  });
  applyEntitlementThemeFallback(expired, target);
  assert.equal(target.dataset.entitlementState, "expired");
  assert.equal(target.dataset.themeSelection, "default");
  assert.equal(target.dataset.themeFallbackReason, "entitlement_expired");
  assert.equal(target.dataset.theme, undefined);

  const valid = entitlementView({
    ...baseApp,
    entitlement: {
      state: "valid",
      theme: "branding",
      fallbackReason: null,
      absentReason: null,
      defaultTheme: false,
      cutsSession: false,
      cutsConnection: false,
      cutsOtherModules: false,
    },
  });
  applyEntitlementThemeFallback(valid, target);
  assert.equal(target.dataset.entitlementState, "valid");
  assert.equal(target.dataset.themeSelection, "branding");
  assert.equal(target.dataset.themeFallbackReason, "");
});

test("app info view carries the normalized entitlement view", () => {
  assert.equal(appInfoView(baseApp).entitlement.state, "absent");
  assert.equal(appInfoView(baseApp).entitlement.theme, "default");
  assert.equal(
    appInfoView({
      ...baseApp,
      entitlement: {
        state: "valid",
        theme: "branding",
        fallbackReason: null,
        absentReason: null,
        defaultTheme: false,
        cutsSession: false,
        cutsConnection: false,
        cutsOtherModules: false,
      },
    }).entitlement.theme,
    "branding",
  );
});

test("entitlement status strings have en source and ko text without Han characters", () => {
  const keys = [
    "module.ui_branding.entitlement.valid",
    "module.ui_branding.entitlement.absent",
    "module.ui_branding.entitlement.expired",
  ] as const;
  for (const key of keys) {
    const en = moduleText(key, "en");
    const ko = moduleText(key, "ko");
    assert.ok(moduleStrings[key].trim().length > 0, `en ${key}`);
    assert.ok(koModuleStrings[key].trim().length > 0, `ko ${key}`);
    assert.doesNotMatch(en, HAN, `en ${key}`);
    assert.doesNotMatch(ko, HAN, `ko ${key}`);
    assert.notEqual(en, ko);
  }
});
