import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build, type Plugin } from "vite";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/ToolbarPreferences.tsx";

const root = fileURLToPath(new URL("../", import.meta.url));
const component = "/src/components/ToolbarPreferences.tsx";

function routes(profile: string, excluded: string[] = []): Plugin {
  const id = "virtual:rete-module-routes";
  return {
    name: "fixture-toolbar-build-selection",
    resolveId: (source) => source === id ? "\0" + id : null,
    load: (source) => source === "\0" + id ? [
      `export const BUILD_PROFILE = ${JSON.stringify(profile)};`,
      `export const EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)};`,
    ].join("\n") : null,
  };
}

const cases = [
  { profile: "full", enabled: true, excluded: [], web: true, desktop: true },
  { profile: "controller", enabled: true, excluded: [], web: true, desktop: true },
  { profile: "web-console", enabled: true, excluded: [], web: false, desktop: false },
  { profile: "agent", enabled: true, excluded: [], web: false, desktop: false },
  { profile: "full", enabled: true, excluded: ["console.web"], web: false, desktop: true },
  { profile: "full", enabled: true, excluded: ["core.ui-shell"], web: true, desktop: false },
  { profile: "full", enabled: false, excluded: [], web: false, desktop: false },
];

for (const fixture of cases) {
  test(`SSR toolbar preferences: ${fixture.profile}, flag=${fixture.enabled}, excluded=${fixture.excluded.join(",")}`, async () => {
    const vite = await createTestServer({
      root,
      configFile: false,
      envFile: false,
      plugins: [react(), routes(fixture.profile, fixture.excluded)],
      define: { "import.meta.env.VITE_RETE_TOOLBAR": JSON.stringify(fixture.enabled ? "1" : "0") },
      appType: "custom",
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    try {
      const view = await vite.ssrLoadModule(component) as typeof View;
      for (const platform of ["web", "desktop"] as const) {
        assert.equal(view.toolbarPreferencesAvailable(platform), fixture[platform], platform);
        for (const lang of ["en", "ko"] as const) {
          const markup = renderToStaticMarkup(createElement(view.ToolbarPreferencesRows, { platform, lang }));
          if (!fixture[platform]) {
            assert.equal(markup, "");
            continue;
          }
          const labels = lang === "en"
            ? ["Auto-hide the toolbar", "Show live statistics", "Show encoder badge"]
            : ["도구 모음 자동 숨김", "실시간 통계 표시", "인코더 배지 표시"];
          const controls = [...markup.matchAll(/<input id="([^"]+)"[^>]*role="switch"[^>]*aria-describedby="([^"]+)"[^>]*checked=""/g)];
          assert.equal(controls.length, labels.length);
          controls.forEach(([, id, hint], index) => {
            assert.ok(markup.includes(`for="${id}">${labels[index]}</label>`));
            assert.ok(markup.includes(`id="${hint}">`));
          });
          assert.doesNotMatch(markup, /role="alert"/);
        }
      }
    } finally {
      await vite.close();
    }
  });
}

test("OFF build drops toolbar preference storage and bilingual copy", async () => {
  for (const enabled of [true, false]) {
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      logLevel: "silent",
      plugins: [react(), routes("full")],
      define: { "import.meta.env.VITE_RETE_TOOLBAR": JSON.stringify(enabled ? "1" : "0") },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: ["src/components/SessionToolbar.tsx", "src/components/SessionView.tsx", "src/components/SettingsView.tsx"],
          formats: ["es"],
        },
        rollupOptions: {
          external: (id, importer) => !!importer && !id.startsWith(root) &&
            !["./ToolbarPreferences", "../lib/toolbar-preferences", "virtual:rete-module-routes"].includes(id),
        },
      },
    });
    const code = [result].flat().flatMap(({ output }) =>
      output.map((item) => item.type === "chunk" ? item.code : ""),
    ).join("\n");
    for (const marker of [
      "rete.toolbarPreferences.v1", "useEnabledToolbarPreferences",
      "With auto-hide on", "자동 숨김이 켜져 있으면",
      "Show live statistics", "실시간 통계 표시",
      "Toolbar preferences could not be saved", "도구 모음 설정을 저장하지 못했습니다",
    ]) {
      assert.equal(code.includes(marker), enabled, marker);
    }
  }
});
