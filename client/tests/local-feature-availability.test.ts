import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Plugin } from "vite";
import type { ModuleId } from "../src/generated/moduleRegistry.ts";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const features = [
  ["ui.minimap", "VITE_RETE_MINIMAP", "local-tool-minimap"],
  ["ui.history", "VITE_RETE_LOCAL_HISTORY", "local-tool-history"],
  ["ui.workspace", "VITE_RETE_WORKSPACE_LAYOUT", "local-tool-workspace"],
  ["ui.snippets", "VITE_RETE_LOCAL_SNIPPETS", "local-tool-snippets"],
  ["ui.power-state", "VITE_RETE_LOCAL_POWER", "local-tool-power-state"],
] as const;

type Tool = typeof features[number][0];
type BuildFlag = typeof features[number][1];

interface Fixture {
  kind?: "web" | "desktop";
  desktopBuild?: boolean;
  platform?: string;
  flags?: Partial<Record<BuildFlag, string>>;
  profile?: "full" | "controller" | "agent" | "web-console";
  excluded?: ModuleId[];
  inactiveOwner?: ModuleId;
}

function fixtureModules({ kind = "web", profile = "full", excluded = [], inactiveOwner }: Fixture): Plugin {
  return {
    name: "local-features-fixture",
    enforce: "pre",
    resolveId(source) {
      if (source === "virtual:rete-module-routes") return "\0local-features-routes";
      if (/^(?:\.\/api|\.\.\/lib\/api)(?:\.ts)?$/.test(source)) return "\0local-features-api";
      if (inactiveOwner && /^(?:\.\/ui-registry|\.\.\/modules\/ui-registry)(?:\.ts)?$/.test(source)) {
        return "\0local-features-registry";
      }
    },
    load(id) {
      if (id === "\0local-features-routes") {
        return `export const BUILD_PROFILE = ${JSON.stringify(profile)},
          EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)}, ACTIVE_MODULE_ROUTES = [];`;
      }
      if (id === "\0local-features-api") {
        return `export const api = { kind: ${JSON.stringify(kind)}, frame: null };`;
      }
      if (id === "\0local-features-registry") {
        return `import { moduleUiRegistration as actual } from "/src/modules/ui-registry.ts";
          export * from "/src/modules/ui-registry.ts";
          export function moduleUiRegistration(id) {
            const entry = actual(id);
            return id === ${JSON.stringify(inactiveOwner)} && entry
              ? { ...entry, manifest: { ...entry.manifest, defaultEnabled: false } }
              : entry;
          }`;
      }
    },
  };
}

const allTools = features.map(([tool]) => tool);
const flags = Object.fromEntries(features.map(([, flag]) => [flag, "1"]));
const web = { flags } satisfies Fixture;
const desktop = { kind: "desktop", flags } satisfies Fixture;
const cases: { name: string; fixture: Fixture; expected: Tool[] }[] = [
  ...features.map(([tool, flag]) => ({
    name: `${flag} only`,
    fixture: { flags: { [flag]: "1" } },
    expected: [tool],
  })),
  { name: "all flags unset", fixture: {}, expected: [] },
  {
    name: "all flags off",
    fixture: { flags: Object.fromEntries(features.map(([, flag]) => [flag, "0"])) },
    expected: [],
  },
  {
    name: "flags require exact opt-in",
    fixture: { flags: Object.fromEntries(features.map(([, flag]) => [flag, "true"])) },
    expected: [],
  },
  { name: "full web", fixture: web, expected: allTools },
  ...["Win32", "MacIntel", "Linux x86_64"].map((platform) => ({
    name: `controller desktop on ${platform}`,
    fixture: { ...desktop, profile: "controller" as const, platform },
    expected: allTools,
  })),
  { name: "agent profile", fixture: { ...desktop, profile: "agent" }, expected: [] },
  { name: "web-console profile", fixture: { ...web, profile: "web-console" }, expected: [] },
  { name: "excluded web owner", fixture: { ...web, excluded: ["console.web"] }, expected: [] },
  { name: "inactive web owner", fixture: { ...web, inactiveOwner: "console.web" }, expected: [] },
  { name: "excluded desktop owner", fixture: { ...desktop, excluded: ["core.ui-shell"] }, expected: [] },
  { name: "inactive desktop owner", fixture: { ...desktop, inactiveOwner: "core.ui-shell" }, expected: [] },
  { name: "web without desktop owner", fixture: { ...web, excluded: ["core.ui-shell"] }, expected: allTools },
  { name: "desktop without web owner", fixture: { ...desktop, excluded: ["console.web"] }, expected: allTools },
  {
    name: "desktop API outside a desktop build",
    fixture: { ...desktop, desktopBuild: false },
    expected: [],
  },
];

for (const { name, fixture, expected } of cases) {
  test(`local feature availability and initially off settings switches: ${name}`, async () => {
    const vite = await createTestServer({
      root,
      configFile: false,
      envFile: false,
      plugins: [react(), fixtureModules(fixture)],
      define: {
        "import.meta.env.RETE_DESKTOP": fixture.desktopBuild ?? fixture.kind === "desktop",
        ...Object.fromEntries(features.map(([, flag]) => [
          `import.meta.env.${flag}`,
          JSON.stringify(fixture.flags?.[flag] ?? ""),
        ])),
        "import.meta.env.VITE_RETE_HOME": JSON.stringify("0"),
        "import.meta.env.VITE_RETE_KEYS": JSON.stringify("0"),
        "import.meta.env.VITE_RETE_PALETTE": JSON.stringify("0"),
      },
      appType: "custom",
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { platform: fixture.platform ?? "Linux x86_64", userAgent: "" },
        configurable: true,
      });
      const { localToolAvailable, localToolEnabled } = await vite.ssrLoadModule("/src/modules/local-tools.ts") as
        typeof import("../src/modules/local-tools.ts");
      const { LocalToolSettings } = await vite.ssrLoadModule("/src/components/LocalToolSettings.tsx") as
        typeof import("../src/components/LocalToolSettings.tsx");

      for (const [tool] of features) {
        assert.equal(localToolAvailable(tool), expected.includes(tool), tool);
        assert.equal(localToolEnabled(tool), false, tool);
      }

      for (const lang of ["en", "ko"] as const) {
        const markup = renderToStaticMarkup(createElement(LocalToolSettings, { lang }));
        const switches = [...markup.matchAll(/<[^>]+\brole="switch"[^>]*>/g)].map(([tag]) => tag);
        assert.equal(switches.length, expected.length, lang);
        for (const [tool, , testId] of features) {
          assert.equal(markup.includes(`data-testid="${testId}"`), expected.includes(tool), `${lang}: ${tool}`);
        }
        for (const toggle of switches) {
          assert.doesNotMatch(toggle, /\sdisabled(?:=|\s|\/?>)|\saria-disabled="true"/);
          assert.doesNotMatch(toggle, /\schecked(?:=|\s|\/?>)|\saria-checked="true"/);
        }
        assert.doesNotMatch(markup, /data-paid-product|data-entitlement/);
      }
    } finally {
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else Reflect.deleteProperty(globalThis, "navigator");
      await vite.close();
    }
  });
}
