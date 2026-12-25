// P8 app-info attribution: values come from AppInfo and branding never hides them.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppInfo } from "../src/lib/api.ts";
import { appInfoView, FALLBACK_PRODUCT_NAME, MISSING_ATTRIBUTION } from "../src/lib/app-info.ts";
import { moduleText } from "../src/lib/module-i18n.ts";
import { moduleStrings } from "../src/locales/en.ts";
import { koModuleStrings } from "../src/locales/ko.ts";

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const MIT_NOTICE = [
  "MIT License",
  "",
  "Copyright (c) 2026 sqlpxc",
  "",
  'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:',
  "",
  "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.",
  "",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
].join("\n");

const baseApp = {
  version: "0.5.7",
  productName: "Airhand",
  manufacturer: "sqlpxc",
  mitCopyright: "Copyright (c) 2026 sqlpxc",
  mitLicenseNotice: MIT_NOTICE,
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

test("app info view uses product name from AppInfo and falls back to Airhand", () => {
  assert.equal(appInfoView(baseApp).productName, "Airhand");
  assert.equal(appInfoView({ ...baseApp, productName: "Acme Remote" }).productName, "Acme Remote");
  assert.equal(appInfoView({ ...baseApp, productName: "   " }).productName, FALLBACK_PRODUCT_NAME);
  assert.equal(appInfoView(null).productName, FALLBACK_PRODUCT_NAME);
  assert.equal(appInfoView(undefined).productName, FALLBACK_PRODUCT_NAME);
});

test("app info view always carries manufacturer, MIT attribution and actual identifiers", () => {
  const branded = {
    ...baseApp,
    productName: "Acme Remote",
    brandId: "acme",
    defaultServer: "relay.acme.example:4433",
    bundleId: "com.acme.remote",
    applicationId: "com.acme.remote.android",
    dataPath: "acme_remote",
    serviceIdentifier: "Acme_Remote_Service",
    virtualDeviceIdentifier: "acme_remote_display",
  } satisfies AppInfo;
  for (const app of [baseApp, branded]) {
    const view = appInfoView(app);
    assert.equal(view.manufacturer, "sqlpxc");
    assert.equal(view.mitCopyright, "Copyright (c) 2026 sqlpxc");
    assert.equal(view.mitLicenseNotice, MIT_NOTICE);
    assert.ok(view.mitLicenseNotice.includes("Permission is hereby granted"));
    assert.ok(view.mitLicenseNotice.includes("Copyright (c) 2026 sqlpxc"));
    assert.deepEqual(
      view.identifiers.map((entry) => entry.id),
      ["bundleId", "applicationId", "dataPath", "serviceIdentifier", "virtualDeviceIdentifier"],
    );
    assert.deepEqual(
      view.identifiers.map((entry) => entry.value),
      [app.bundleId, app.applicationId, app.dataPath, app.serviceIdentifier, app.virtualDeviceIdentifier],
    );
  }
  assert.equal(appInfoView(branded).brandId, "acme");
  assert.equal(appInfoView(branded).defaultServer, "relay.acme.example:4433");
  assert.equal(appInfoView(baseApp).brandId, null);
  assert.equal(appInfoView(baseApp).defaultServer, null);
});

test("app info view keeps attribution labels and identifier slots before data loads", () => {
  const view = appInfoView(null);
  assert.equal(view.manufacturer, MISSING_ATTRIBUTION);
  assert.equal(view.mitCopyright, MISSING_ATTRIBUTION);
  assert.equal(view.mitLicenseNotice, MISSING_ATTRIBUTION);
  assert.equal(view.identifiers.length, 5);
  for (const entry of view.identifiers) assert.equal(entry.value, MISSING_ATTRIBUTION);
});

test("app info attribution labels have en source and ko text without Han characters", () => {
  const keys = [
    "about.attribution",
    "about.manufacturer",
    "about.mitCopyright",
    "about.license",
    "about.mitLicenseNotice",
    "about.identifiers",
    "about.identifier.bundleId",
    "about.identifier.applicationId",
    "about.identifier.dataPath",
    "about.identifier.serviceIdentifier",
    "about.identifier.virtualDeviceIdentifier",
  ] as const;
  for (const key of keys) {
    const en = moduleText(key, "en");
    const ko = moduleText(key, "ko");
    assert.ok(moduleStrings[key].trim().length > 0, `en ${key}`);
    assert.ok(koModuleStrings[key].trim().length > 0, `ko ${key}`);
    assert.doesNotMatch(en, HAN, `en ${key}`);
    assert.doesNotMatch(ko, HAN, `ko ${key}`);
    assert.notEqual(en, ko);
    assert.equal(moduleStrings[key], en);
    assert.equal(koModuleStrings[key], ko);
  }
});
