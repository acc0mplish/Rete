import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build, type Plugin } from "vite";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/ViewFilter.tsx";

const root = fileURLToPath(new URL("../", import.meta.url));

function routes(profile: string, excluded: string[] = []): Plugin {
  const id = "virtual:rete-module-routes";
  return {
    name: "fixture-view-filter-build-selection",
    resolveId: (source) => source === id ? "\0" + id : null,
    load: (source) => source === "\0" + id ? [
      `export const BUILD_PROFILE = ${JSON.stringify(profile)};`,
      `export const EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)};`,
    ].join("\n") : null,
  };
}

const fixtures = [
  { profile: "full", excluded: [], web: true, desktop: true },
  { profile: "controller", excluded: [], web: true, desktop: true },
  { profile: "agent", excluded: [], web: false, desktop: false },
  { profile: "web-console", excluded: [], web: false, desktop: false },
  { profile: "full", excluded: ["console.web"], web: false, desktop: true },
  { profile: "full", excluded: ["core.ui-shell"], web: true, desktop: false },
  { profile: "full", excluded: ["core.controller"], web: true, desktop: false },
];

function viewServer(fixture: typeof fixtures[number], plugins: Plugin[] = []) {
  return createTestServer({
    root,
    configFile: false,
    envFile: false,
    plugins: [
      react(),
      ...plugins,
      routes(fixture.profile, fixture.excluded),
      {
        name: "fixture-view-filter-backend",
        enforce: "pre",
        resolveId(source, importer) {
          if (!importer?.endsWith("/components/ViewFilter.tsx")) return null;
          if (source === "../lib/api") return "\0view-filter-api";
          if (source === "../lib/store") return "\0view-filter-store";
          return null;
        },
        load(id) {
          if (id === "\0view-filter-api") return 'export const api = { kind: "web" };';
          if (id === "\0view-filter-store") return "export const isDesktop = () => false, useStore = () => false;";
          return null;
        },
      },
    ],
    define: { "import.meta.env.VITE_RETE_VIEW_FILTER": '"1"' },
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
}

for (const fixture of fixtures) {
  test(`view filter profile ${fixture.profile}, excluded ${fixture.excluded.join(",")}`, async () => {
    const vite = await viewServer(fixture);
    try {
      const view = await vite.ssrLoadModule("/src/components/ViewFilter.tsx") as typeof View;
      assert.equal(view.viewFilterAvailable("web"), fixture.web);
      assert.equal(view.viewFilterAvailable("desktop"), fixture.desktop);
    } finally {
      await vite.close();
    }
  });
}

test("AV1 High selection or encoder use disables viewing aids with localized status", async (t) => {
  const vite = await viewServer(fixtures[0], [{
    name: "fixture-view-filter-controls-ssr",
    enforce: "pre",
    transform(code, id, options) {
      if (!options?.ssr) return;
      if (id.endsWith("/src/lib/i18n.ts")) {
        return code.replaceAll(
          "useSyncExternalStore(subscribe, getLang)",
          "useSyncExternalStore(subscribe, getLang, getLang)",
        );
      }
      if (id.endsWith("/components/ViewFilter.tsx")) {
        // Run the initial effect refresh during SSR and supply the options snapshot.
        return code.replaceAll("useEffect", "useMemo")
          .replace("    () => viewOptions(s),", "    () => viewOptions(s),\n    () => viewOptions(s),")
          + "\nconst document = { hidden: false, addEventListener() {}, removeEventListener() {} };";
      }
    },
  }]);
  t.after(() => vite.close());
  const { default: ViewFilterControls } =
    await vite.ssrLoadModule("/src/components/ViewFilter.tsx") as typeof View;
  const { setLang } = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");
  const messages = {
    en: "Viewing aids are paused while AV1 High (True Color) is selected or in use.",
    ko: "AV1 High(트루컬러)가 선택되어 있거나 사용 중이면 보기 보조가 일시 중지됩니다.",
  };
  for (const lang of ["en", "ko"] as const) {
    setLang(lang);
    for (const [selected, encoder] of [["av1High", "av1"], ["av1", "av1High"]]) {
      const s = {
        state: "live", mode: "desktop", settings: { codec: selected }, encoder: { codec: encoder },
      } as Parameters<typeof ViewFilterControls>[0]["s"];
      const html = renderToStaticMarkup(createElement(ViewFilterControls, { s }));
      assert.match(html, /<fieldset\b[^>]*\bdisabled=""[^>]*>/);
      assert.equal(html.match(/<p\b[^>]*role="status"[^>]*>([^<]*)<\/p>/)?.[1], messages[lang]);
    }
  }
});

for (const appLockMs of [null, 60_000]) {
  test(`main and QualityPanel lazily include view-filter JS and CSS only with the flag (lock ${appLockMs ?? "off"})`, async () => {
    await checkViewFilterBuild(appLockMs);
  });
}

async function checkViewFilterBuild(appLockMs: number | null) {
  const bundledImports = new Set([
    "./components/ManagedAppLock",
    "./components/ViewFilter", "./ViewFilter", "./viewFilter.css",
    "../lib/view-filter", "../lib/view-lens", "./view-filter.ts",
    "virtual:rete-module-routes",
  ]);
  for (const enabled of [true, false]) {
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      plugins: [react(), routes("full")],
      logLevel: "silent",
      define: {
        __RETE_APP_LOCK_MS__: JSON.stringify(appLockMs),
        "import.meta.env.VITE_RETE_VIEW_FILTER": JSON.stringify(enabled ? "1" : "0"),
      },
      build: {
        write: false,
        minify: false,
        lib: { entry: ["src/main.tsx", "src/components/QualityPanel.tsx"], formats: ["es"] },
        rollupOptions: {
          external: (id, importer) => !!importer && !id.startsWith(root) && !bundledImports.has(id),
        },
      },
    });
    const output = [result].flat().flatMap(({ output }) => output);
    const scripts = output.flatMap((item) => item.type === "chunk" ? [item.code] : []).join("\n");
    const styles = output.flatMap((item) => item.type === "asset" && item.fileName.endsWith(".css")
      ? [String(item.source)] : []).join("\n");
    for (const marker of ["Viewing aids", "rete-view-red-green", "data-view-lens"]) {
      assert.equal(scripts.includes(marker), enabled, marker);
    }
    assert.equal(styles.includes("data-rete-view-filter"), enabled);
    assert.equal(styles.includes(".view-filter-controls"), enabled);
    const lazyChunks = (component: string, expected: boolean) => {
      const files = output.flatMap((item) =>
        item.type === "chunk" && item.moduleIds.some((id) => id.endsWith(`/src/components/${component}.tsx`))
          ? [item.fileName] : []);
      assert.equal(files.length, expected ? 1 : 0, component);
      return files;
    };
    const filter = lazyChunks("ViewFilter", enabled);
    const lock = lazyChunks("ManagedAppLock", appLockMs !== null);
    if (enabled && appLockMs !== null) assert.notEqual(filter[0], lock[0]);
    for (const name of ["main", "QualityPanel"]) {
      const entry = output.find((item) => item.type === "chunk" && item.isEntry && item.name === name);
      assert.ok(entry?.type === "chunk", name);
      const expected = name === "main" ? [...filter, ...lock] : [...filter];
      assert.deepEqual([...entry.dynamicImports].sort(), expected.sort(), name);
    }
  }
}

test("computed CSS overrides pause both aids after activation without a retry loop", async (t) => {
  const vite = await viewServer(fixtures[0], [{
    name: "fixture-view-effects",
    enforce: "pre",
    transform(code, id) {
      if (id.endsWith("/components/ViewFilter.tsx")) {
        return code + "\nexport { attachViewEffects, hasFilterConflict, rejectedFilter, setViewOptions, viewOptions };";
      }
      if (id.endsWith("/lib/view-lens.ts")) {
        return "export function attachLens(s) { s.starts++; s.lens = true; return () => { s.lens = false; }; }";
      }
    },
  }]);
  t.after(() => vite.close());
  const view = await vite.ssrLoadModule("/src/components/ViewFilter.tsx");
  let frame: () => void;
  let attribute: string | null = null;
  let external = "";
  let conditional = "";
  const own: Record<string, string> = { contrast: "contrast(1.5)" };
  const canvas = {
    isConnected: true, style: { filter: "" }, ownerDocument: { URL: "https://rete.test/view#session" },
    checkVisibility: () => true, getBoundingClientRect: () => ({ width: 800, height: 600 }),
    getAttribute: () => attribute,
    setAttribute: (_: string, value: string) => { attribute = value; },
    removeAttribute: () => { attribute = null; },
  };
  const events = { addEventListener() {}, removeEventListener() {} };
  const browser = {
    window: events, document: events, CSS: { supports: () => true },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame(callback: () => void) { frame = callback; return 1; },
    cancelAnimationFrame() {},
    // Model the winning declaration, including !important with no inline style.
    getComputedStyle: () => ({ filter: external || (attribute ? conditional || own[attribute] : "none") }),
  };
  for (const [key, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const s = {
    state: "live", mode: "desktop", settings: {}, lens: false, starts: 0,
    screen: { querySelector: () => null, querySelectorAll: () => [canvas] },
    subscribe: () => () => {},
  };
  view.setViewOptions(s, { filter: "contrast", lens: 2 });
  const stop = view.attachViewEffects(s);
  try {
    for (const [filter, computed] of [
      ["contrast", "contrast(1.5)"], ["contrast", "contrast(150%)"],
      ["red-green", 'url("#rete-view-red-green")'], ["red-green", "url(#rete-view-red-green)"],
      ["blue-yellow", 'url("https://rete.test/view#rete-view-blue-yellow")'],
    ]) {
      own[filter] = computed;
      view.setViewOptions(s, { filter, lens: 2 });
      frame!();
      assert.equal(attribute, filter);
      assert.equal(s.lens, true);
      assert.equal(s.starts, 1);
    }
    external = 'url("https://other.test/view#rete-view-blue-yellow")';
    frame!();
    assert.equal(attribute, null);
    assert.equal(s.lens, false);
    assert.equal(view.hasFilterConflict([canvas]), true);
    frame!();
    assert.equal(s.starts, 1);
    external = "";
    frame!();
    assert.equal(s.lens, true);
    conditional = own["blue-yellow"] + " blur(2px)";
    frame!();
    frame!();
    assert.equal(attribute, null);
    assert.equal(s.lens, false);
    assert.equal(s.starts, 2);
    assert.deepEqual(view.viewOptions(s), { filter: "off", lens: 0 });
    assert.equal(view.rejectedFilter.has(s), true);
  } finally {
    stop();
  }
});
