import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/VirtualDisplayPanel.tsx";
import type * as I18n from "../src/lib/i18n.ts";
import { createTestServer } from "./vite-test-cache.ts";

type Session = Parameters<typeof View.VirtualDisplayPanel>[0]["s"];
const routesId = "virtual:rete-module-routes";
const apiFixtureId = "\0virtual:virtual-layout-conflict-api";
let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;
let i18n: typeof I18n;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react(), {
      name: "virtual-layout-conflict-ssr-fixtures",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === routesId) return "\0" + routesId;
        if (id === "./api" && importer?.endsWith("/src/lib/local-screen.ts")) return apiFixtureId;
        return null;
      },
      load(id) {
        // Keep the real screen helper without initializing the browser backend's Worker.
        if (id === apiFixtureId) return "export const api = {};";
        if (id === "\0" + routesId) return `
          export const ACTIVE_MODULE_ROUTES = [];
          export const BUILD_PROFILE = "full";
          export const EXCLUDED_MODULE_IDS = [];
        `;
        return null;
      },
      transform(code, id, options) {
        if (!options?.ssr || !id.endsWith("/src/lib/i18n.ts")) return;
        return code.replaceAll(
          "useSyncExternalStore(subscribe, getLang)",
          "useSyncExternalStore(subscribe, getLang, getLang)",
        );
      },
    }],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/VirtualDisplayPanel.tsx") as typeof View;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof I18n;
});

after(async () => { await vite?.close(); });

function render(virtualLayoutConflict: boolean, restoreReason?: "driverMissing") {
  const s = { virtualLayoutConflict, virtualDisplay: null, virtualLayout: null } as unknown as Session;
  return renderToStaticMarkup(createElement(view.VirtualDisplayPanel, { s, restoreReason }));
}

const messages = {
  en: /reported display layout changed.*saved layout was not applied automatically.*Review the current screens before applying a layout manually/,
  ko: /보고된 화면 배치가 변경되어 저장된 배치를 자동으로 적용하지 않았습니다.*수동으로 적용하기 전에 현재 화면 구성을 확인하세요/,
};

for (const lang of ["en", "ko"] as const) {
  test(`virtual display panel renders the layout conflict warning in ${lang}`, () => {
    i18n.setLang(lang);
    const warning = render(true).match(/<div class="field-hint" role="status" data-testid="virtual-layout-conflict">([^<]+)<\/div>/);
    assert.ok(warning);
    assert.match(warning[1], messages[lang]);
    assert.doesNotMatch(render(false), /data-testid="virtual-layout-conflict"/);
  });
}

for (const lang of ["en", "ko"] as const) {
  test(`restore reason is informational and independent of manual layout conflict in ${lang}`, () => {
    i18n.setLang(lang);
    const markup = render(false, "driverMissing");
    assert.match(markup, /role="status" data-testid="virtual-restore-reason"/);
    assert.match(markup, lang === "en" ? /driver is unavailable/ : /드라이버를 사용할 수 없어/);
    assert.doesNotMatch(markup, /data-testid="virtual-layout-(conflict|confirm)"/);
    assert.doesNotMatch(render(false), /data-testid="virtual-restore-reason"/);
  });
}
