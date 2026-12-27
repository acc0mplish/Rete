import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/HomeQuickTools.tsx";
import type * as I18n from "../src/lib/i18n.ts";
import type { HomeToolContext } from "../src/lib/home-tools.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;
let i18n: typeof I18n;

before(async () => {
  vite = await createTestServer({
    root,
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [react(), {
      name: "quick-tools-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id === "./api" || id === "../lib/api") return "\0quick-tools-api";
        if (id === "virtual:rete-module-routes") return "\0quick-tools-routes";
      },
      load(id) {
        if (id === "\0quick-tools-api") return 'export const api = { kind: "web", frame: null };';
        if (id === "\0quick-tools-routes") {
          return 'export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [], ACTIVE_MODULE_ROUTES = [];';
        }
      },
    }],
  });
  view = await vite.ssrLoadModule("/src/components/HomeQuickTools.tsx");
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts");
});

after(async () => {
  await vite?.close();
});

const web: HomeToolContext = {
  platform: "web",
  enabled: (id) => id === "console.web" || id === "core.controller",
  hasDevices: true,
  grid: true,
  host: true,
  updates: true,
  blocked: false,
};

function render(context: HomeToolContext, lang: I18n.Lang = "en") {
  i18n.setLang(lang);
  return renderToStaticMarkup(createElement(view.HomeQuickToolsButtons, {
    context, lang, t: i18n.t, onActivate: () => assert.fail("render must not activate a tool"),
  }));
}

test("SSR labels and orders the web tools in English and Korean", () => {
  for (const [lang, group, labels] of [
    ["en", "Quick tools", ["Find devices", "General", "Server"]],
    ["ko", "빠른 도구", ["기기 검색", "일반", "서버"]],
  ] as const) {
    const html = render(web, lang);
    assert.ok(html.includes(`role="group" aria-label="${group}"`));
    assert.deepEqual([...html.matchAll(/<span>([^<]+)<\/span><\/button>/g)].map((m) => m[1]), labels);
    assert.equal((html.match(/<button type="button"/g) ?? []).length, labels.length);
    assert.doesNotMatch(html, /aria-disabled|tabindex="-1"/);
  }
});

test("blocked tools leave the tab order and unavailable tools have no button", () => {
  const html = render({ ...web, blocked: true, hasDevices: false });
  assert.equal((html.match(/aria-disabled="true" tabindex="-1"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /Find devices|Multi-screen overview|This device|Updates/);
  assert.equal(render({ ...web, enabled: () => false }), "");
});

test("only the enabled build emits the lazy quick tools JavaScript and CSS", async () => {
  for (const enabled of [true, false]) {
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "silent",
      define: { "import.meta.env.VITE_RETE_HOME": JSON.stringify(enabled ? "1" : "0") },
      build: {
        write: false,
        minify: false,
        lib: { entry: "src/components/HomeView.tsx", formats: ["es"] },
        rollupOptions: {
          external: (id, importer) => !!importer && !id.startsWith(root) &&
            !["./HomeQuickTools", "./homeQuickTools.css", "./homeToolContext", "../lib/home-tools"].includes(id),
        },
      },
    });
    const output = [result].flat().flatMap(({ output }) => output);
    assert.equal(output.some((item) =>
      item.type === "chunk" && item.isDynamicEntry && item.facadeModuleId?.endsWith("/HomeQuickTools.tsx")),
    enabled);
    assert.equal(output.some((item) =>
      item.type === "chunk" && item.code.includes("Find devices")), enabled);
    assert.equal(output.some((item) =>
      item.type === "asset" && item.fileName.endsWith(".css") && String(item.source).includes(".home-quick-tools")),
    enabled);
  }
});
