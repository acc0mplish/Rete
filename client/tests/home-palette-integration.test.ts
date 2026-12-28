import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build, type Plugin } from "vite";
import type { AppInfo, HostState, SavedDevice, UpdateStatus } from "../src/lib/api.ts";
import type { PaletteAction } from "../src/lib/palette-actions.ts";
import type { ModuleId } from "../src/generated/moduleRegistry.ts";
import type { Session } from "../src/lib/store.ts";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const relay = "selected.example:443";
const gridLabel = "Multi-screen overview";

function flags(palette: boolean, home: boolean, toolbar: boolean) {
  return {
    "import.meta.env.VITE_RETE_PALETTE": JSON.stringify(palette ? "1" : "0"),
    "import.meta.env.VITE_RETE_HOME": JSON.stringify(home ? "1" : "0"),
    "import.meta.env.VITE_RETE_TOOLBAR": JSON.stringify(toolbar ? "1" : "0"),
  };
}

interface Fixture {
  platform?: "web" | "desktop";
  profile?: "full" | "controller" | "web-console" | "agent";
  excluded?: ModuleId[];
  wall?: boolean;
  palette?: boolean;
  home?: boolean;
  toolbar?: boolean;
}

function fixtureModules({ platform = "web", profile = "full", excluded = [], wall }: Fixture): Plugin {
  return {
    name: "home-palette-fixture",
    enforce: "pre",
    resolveId(source) {
      if (source === "virtual:rete-module-routes") return "\0palette-routes";
      if (/^(?:\.\/api|\.\.\/lib\/api)(?:\.ts)?$/.test(source)) return "\0palette-backend";
      if (/^\.\.\/lib\/store(?:\.ts)?$/.test(source)) return "\0palette-ssr-store";
      if (/^\.\.\/lib\/i18n(?:\.ts)?$/.test(source)) return "\0palette-ssr-locale";
      if (source === "../modules/local-tools") return "\0palette-ssr-local-tools";
      if (source === "../lib/local-tool-preferences" || source === "virtual:palette-preferences") {
        return "\0palette-preferences";
      }
      if (source === "./CommandPalette" || source === "virtual:palette-command") return "\0palette-command";
      if (wall && /^\.\.\/modules\/ui-registry(?:\.ts)?$/.test(source)) return "\0palette-wall";
    },
    load(id) {
      if (id === "\0palette-routes") {
        return `export const BUILD_PROFILE = ${JSON.stringify(profile)},
          EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)}, ACTIVE_MODULE_ROUTES = [];`;
      }
      if (id === "\0palette-backend") {
        const capability = platform === "desktop" ? "{}" : "undefined";
        return `export const api = { kind: ${JSON.stringify(platform)}, host: ${capability}, updates: ${capability} };`;
      }
      // Browser-only hooks have no server snapshot. Read the same production
      // stores synchronously for SSR; the coordinator exercises subscriptions in Chrome.
      if (id === "\0palette-ssr-store") {
        return `import { store } from "/src/lib/store.ts";
          export * from "/src/lib/store.ts";
          export const useStore = (select) => select(store.get());`;
      }
      if (id === "\0palette-ssr-locale") {
        return `import { getLang, t } from "/src/lib/i18n.ts";
          export * from "/src/lib/i18n.ts";
          export const useLang = getLang, useT = () => t;`;
      }
      if (id === "\0palette-ssr-local-tools") {
        // SSR uses build availability; read the production client snapshot for this fixture.
        return `import { localToolEnabled } from "/src/modules/local-tools.ts";
          export * from "/src/modules/local-tools.ts";
          export const useLocalToolEnabled = localToolEnabled;`;
      }
      if (id === "\0palette-preferences") {
        return `import { createLocalToolPreferences } from "/src/lib/local-tool-preferences.ts";
          const values = new Map();
          const preferences = createLocalToolPreferences({
            getItem: (key) => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value),
          });
          export const localToolPreferences = () => preferences;`;
      }
      if (id === "\0palette-command") {
        return `import { createElement } from "react";
          import { CommandPalette as Actual } from "/src/components/CommandPalette.tsx";
          export let command;
          export function CommandPalette(props) {
            command = props;
            return createElement(Actual, props);
          }`;
      }
      if (id === "\0palette-wall") {
        return `import { moduleUiRegistration as actual } from "/src/modules/ui-registry.ts";
          export * from "/src/modules/ui-registry.ts";
          export function moduleUiRegistration(id) {
            const entry = actual(id);
            return id === "ops.wall" && entry
              ? { ...entry, manifest: { ...entry.manifest, defaultEnabled: true } }
              : entry;
          }`;
      }
    },
  };
}

const device: SavedDevice = {
  server: relay, code: "123456", alias: "Saved desk", name: "Desk", os: "linux",
  resume: null, hostKey: null, lastUsed: 0, quality: null,
};

type DesktopSession = Extract<Session, { kind: "desktop" }>;

function liveDesktop(
  id: string,
  hostName: string,
  server = relay,
  code = "456789",
  mode: "desktop" | "viewOnly" = "desktop",
): DesktopSession {
  // Only the store and palette read this session. No transport is created.
  const session: Pick<DesktopSession,
    "id" | "hostName" | "kind" | "mode" | "initialMode" | "state" | "server" | "code" |
    "subscribe" | "setVisible" | "setForeground" | "dispose"
  > = {
    id, hostName, kind: "desktop", mode, initialMode: mode, state: "live", server, code,
    subscribe: () => () => true, setVisible() {}, setForeground() {}, dispose() {},
  };
  return session as DesktopSession;
}

async function withPalette(fixture: Fixture, verify: (view: {
  render: (lang?: "en" | "ko") => string;
  action: (id: string) => () => void;
  setPalette: (enabled: boolean) => void;
  store: typeof import("../src/lib/store.ts").store;
}) => void) {
  const vite = await createTestServer({
    root,
    configFile: false,
    envFile: false,
    plugins: [react(), fixtureModules(fixture)],
    define: flags(fixture.palette ?? true, fixture.home ?? true, fixture.toolbar ?? true),
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { HomePalette } = await vite.ssrLoadModule("/src/components/HomePalette.tsx") as
      typeof import("../src/components/HomePalette.tsx");
    const { store } = await vite.ssrLoadModule("/src/lib/store.ts") as typeof import("../src/lib/store.ts");
    const { setLang } = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof import("../src/lib/i18n.ts");
    const { localToolPreferences } = await vite.ssrLoadModule("virtual:palette-preferences") as
      typeof import("../src/lib/local-tool-preferences.ts");
    const commands = await vite.ssrLoadModule("virtual:palette-command") as {
      command?: { actions: PaletteAction[]; onChoose: (action: PaletteAction) => void };
    };
    store.configureServers({ server: relay } as AppInfo);
    store.setDevices([device, { ...device, server: "unselected.example:443", alias: "Other relay desk" }]);
    store.setHost({ available: true } as HostState);
    store.setUpdate({ enabled: true } as UpdateStatus);
    store.add(liveDesktop("live-1", "Live desktop one"));
    store.add(liveDesktop("live-2", "Live desktop two"));
    store.goHome();
    verify({
      store,
      setPalette(enabled) {
        assert.equal(localToolPreferences().set("ui.palette", enabled), true);
      },
      action(id) {
        const command = commands.command;
        const action = command?.actions.find((item) => item.id === id);
        assert.ok(command && action, id);
        return () => command.onChoose(action);
      },
      render(lang = "en") {
        setLang(lang);
        return renderToStaticMarkup(createElement(HomePalette, {
          onDevice: () => assert.fail("render must not activate a device"),
          onSearch: () => assert.fail("render must not focus device search"),
        }));
      },
    });
  } finally {
    await vite.close();
  }
}

function assertGeneralHint(markup: string, lang: "en" | "ko", enabled: boolean) {
  const [general, settings, toolbar] = lang === "ko"
    ? ["일반", "설정", "도구 모음"]
    : ["General", "Settings", "Toolbar"];
  const hint = enabled ? `${settings} · ${toolbar}` : settings;
  assert.ok(markup.includes(`<span>${general}</span><span class="command-palette-hint">${hint}</span>`));
  assert.deepEqual(markup.match(/Toolbar|도구 모음/g) ?? [], enabled ? [toolbar] : []);
}

function options(markup: string): string[] {
  return [...markup.matchAll(/<li\b[^>]*role="option"[^>]*><span>([^<]*)<\/span>/g)].map((match) => match[1]);
}

test("actual web palette renders localized actions and only the selected relay's saved devices", async () => {
  await withPalette({}, ({ render, store }) => {
    for (const [language, title, search, general, server, about] of [
      ["en", "Command palette", "Find devices", "General", "Server", "About"],
      ["ko", "명령 팔레트", "기기 검색", "일반", "서버", "정보"],
    ] as const) {
      const markup = render(language);
      assert.match(markup, /<dialog\b/);
      assert.ok(markup.includes(title));
      assertGeneralHint(markup, language, true);
      assert.deepEqual(options(markup).sort(), [
        general, server, about, search, "Saved desk", "Live desktop one", "Live desktop two",
      ].sort());
    }
    store.setDevices([{ ...device, server: "unselected.example:443" }]);
    assert.ok(!options(render()).includes("Find devices"));
    store.setDevices([device]);
    store.patchDraft({ busy: true });
    const blocked = render();
    assert.match(blocked, /<button\b[^>]*aria-haspopup="dialog"[^>]*\bdisabled=""/);
    assert.ok(!options(blocked).includes("Find devices"));
  });
});

test("session hints distinguish relays by sorted ordinal without exposing addresses", async () => {
  const otherRelay = "unselected.example:443";
  const firstRelay = "first.example:443";

  for (const excluded of [[], ["core.controller"]] satisfies ModuleId[][]) {
    await withPalette({ excluded }, ({ render, store }) => {
      store.add(liveDesktop("other", "Other live desktop", otherRelay));
      store.add(liveDesktop("unique", "Other unique desktop", otherRelay, "789012"));
      store.add(liveDesktop("view-only", "View-only desktop", firstRelay, undefined, "viewOnly"));
      store.goHome();

      for (const [language, open, relayLabel] of [
        ["en", "Open", "Relay"],
        ["ko", "열기", "중계"],
      ] as const) {
        const markup = render(language);
        assert.ok(!options(markup).includes("Other relay desk"));
        assert.ok(!options(markup).includes("View-only desktop"));
        for (const address of [relay, otherRelay, firstRelay]) {
          assert.ok(!markup.includes(address));
        }
        for (const [label, code, ordinal] of [
          ["Live desktop one", "456 789", 2],
          ["Live desktop two", "456 789", 2],
          ["Other live desktop", "456 789", 3],
          ["Other unique desktop", "789 012", 3],
        ] as const) {
          assert.equal(options(markup).includes(label), excluded.length === 0, label);
          if (!excluded.length) {
            const hint = `${open} · ${code} · ${relayLabel} #${ordinal}`;
            assert.ok(markup.includes(
              `<span>${label}</span><span class="command-palette-hint">${hint}</span>`,
            ), hint);
          }
        }
      }
    });
  }
});

test("HOME off preserves legacy palette and Toolbar hint while Toolbar off removes the hint", async () => {
  for (const toolbar of [true, false]) {
    await withPalette({ home: false, toolbar }, ({ render }) => {
      const markup = render();
      assert.deepEqual(options(markup).sort(), [
        "General", "Server", "About", "Saved desk", "Live desktop one", "Live desktop two",
      ].sort());
      assertGeneralHint(markup, "en", toolbar);
      assertGeneralHint(render("ko"), "ko", toolbar);
    });
  }
});

test("local palette switch hides the palette and blocks stale commands until re-enabled", async () => {
  await withPalette({ home: false, toolbar: false }, ({ render, action, setPalette, store }) => {
    assert.match(render(), /<dialog\b/);
    const openSession = action("session:live-1");
    const openSettings = action("settings:server");

    setPalette(false);
    assert.equal(render(), "");
    openSession();
    assert.equal(store.get().view, "home");
    openSettings();
    assert.equal(store.get().view, "home");

    setPalette(true);
    assert.match(render(), /<dialog\b/);
    action("session:live-1")();
    assert.equal(store.get().view, "live-1");
    store.goHome();
    render();
    action("settings:server")();
    assert.equal(store.get().view, "settings");
    assert.equal(store.get().settingsSection, "server");
  });
});

test("desktop profile and synthetic module exclusions govern actual palette visibility", async () => {
  const cases: { fixture: Fixture; visible?: boolean; host?: boolean; updates?: boolean; controller?: boolean }[] = [
    { fixture: { platform: "desktop" }, host: true, updates: true, controller: true },
    { fixture: { platform: "desktop", profile: "controller" }, updates: true, controller: true },
    { fixture: { platform: "desktop", excluded: ["system.update"] }, host: true, controller: true },
    { fixture: { excluded: ["core.controller"] } },
    { fixture: { excluded: ["console.web"] }, visible: false },
    { fixture: { platform: "desktop", excluded: ["core.ui-shell"] }, visible: false },
    { fixture: { palette: false }, visible: false },
    { fixture: { profile: "web-console" }, visible: false },
    { fixture: { profile: "agent" }, visible: false },
  ];
  for (const { fixture, visible = true, host = false, updates = false, controller = false } of cases) {
    await withPalette(fixture, ({ render, setPalette }) => {
      const markup = render();
      if (!visible) {
        assert.equal(markup, "", JSON.stringify(fixture));
        setPalette(false);
        setPalette(true);
        assert.equal(render(), "", JSON.stringify(fixture));
        return;
      }
      assert.deepEqual(options(markup).sort(), [
        "General", "Server", "About",
        ...(host ? ["This device"] : []),
        ...(updates ? ["Updates"] : []),
        ...(controller ? ["Find devices", "Saved desk", "Live desktop one", "Live desktop two"] : []),
      ].sort(), JSON.stringify(fixture));
    });
  }
});

test("grid command requires grid state and a registered, non-excluded wall", async () => {
  for (const excluded of [[], ["ops.wall"]] satisfies ModuleId[][]) {
    await withPalette({ wall: true, excluded }, ({ render, store }) => {
      assert.equal(options(render()).includes(gridLabel), excluded.length === 0);
      store.remove("live-2");
      assert.ok(!options(render()).includes(gridLabel));
    });
  }
});

test("all four PALETTE and HOME builds emit only their feature chunks and CSS", async () => {
  const bundled = new Set([
    "./DeviceList", "./HomePalette", "./CommandPalette", "./commandPalette.css",
    "./HomeQuickTools", "./homeQuickTools.css", "./homeToolContext", "../lib/home-tools",
  ]);
  for (const palette of [false, true]) {
    for (const home of [false, true]) {
      const result = await build({
        root,
        configFile: false,
        envFile: false,
        plugins: [react()],
        define: flags(palette, home, true),
        logLevel: "silent",
        build: {
          write: false,
          minify: false,
          lib: { entry: "src/components/HomeView.tsx", formats: ["es"] },
          rollupOptions: {
            external: (id, importer) => !!importer && !id.startsWith(root) &&
              !bundled.has(id.replace(/\.[jt]sx?$/, "")),
          },
        },
      });
      const output = [result].flat().flatMap((buildResult) => {
        assert.ok("output" in buildResult, "Expected build output, received a watcher");
        return buildResult.output;
      });
      const dynamic = (name: string) => output.some((item) =>
        item.type === "chunk" && item.isDynamicEntry && item.facadeModuleId?.endsWith(`/${name}.tsx`));
      const module = (name: string) => output.some((item) => item.type === "chunk" &&
        Object.keys(item.modules).some((id) => id.endsWith(`/${name}`)));
      const css = (selector: string) => output.some((item) => item.type === "asset" &&
        item.fileName.endsWith(".css") && String(item.source).includes(selector));
      const combination = `PALETTE=${+palette}, HOME=${+home}`;
      assert.equal(dynamic("HomePalette"), palette, combination);
      assert.equal(css(".command-palette"), palette, combination);
      assert.equal(dynamic("HomeQuickTools"), home, combination);
      assert.equal(css(".home-quick-tools"), home, combination);
      assert.equal(module("homeToolContext.ts"), home || palette, combination);
      assert.equal(output.some((item) => item.type === "chunk" && item.code.includes("Find devices")),
        home, combination);
    }
  }
});
