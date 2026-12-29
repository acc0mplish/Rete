import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Plugin } from "vite";
import { APP_REGISTRY, REGISTRY, type ModuleId } from "../src/generated/moduleRegistry.ts";
import type { LocalTool } from "../src/lib/local-tool-preferences.ts";
import { MODULE_UI_REGISTRY } from "../src/modules/ui-registry.ts";
import { createTestServer } from "./vite-test-cache.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const controls = [
  ["ui.home", "local-tool-home"],
  ["ui.keys", "local-tool-keys"],
  ["ui.palette", "local-tool-palette"],
  ["ui.backup", "local-tool-backup"],
] as const;

interface Fixture {
  kind?: "web" | "desktop";
  desktopBuild?: boolean;
  platform?: string;
  home?: string;
  keys?: string;
  palette?: string;
  backup?: string;
  policy?: "__RETE_MANAGED_QUALITY__" | "__RETE_BRANDING__" | "__RETE_OTP_POLICY__" | "__RETE_APP_LOCK_MS__";
  brandId?: string;
  appPending?: boolean;
  noCrypto?: boolean;
  profile?: "full" | "controller" | "agent" | "web-console";
  excluded?: ModuleId[];
  inactiveOwner?: ModuleId;
}

function fixtureModules({ kind = "web", profile = "full", excluded = [], inactiveOwner, brandId, appPending }: Fixture): Plugin {
  return {
    name: "local-tools-fixture",
    enforce: "pre",
    resolveId(source) {
      if (source === "virtual:rete-module-routes") return "\0local-tools-routes";
      if (/^(?:\.\/api|\.\.\/lib\/api)(?:\.ts)?$/.test(source)) return "\0local-tools-api";
      if (source === "../lib/store") return "\0local-tools-store";
      if (inactiveOwner && /^(?:\.\/ui-registry|\.\.\/modules\/ui-registry)(?:\.ts)?$/.test(source)) {
        return "\0local-tools-registry";
      }
    },
    load(id) {
      if (id === "\0local-tools-routes") {
        return `export const BUILD_PROFILE = ${JSON.stringify(profile)},
          EXCLUDED_MODULE_IDS = ${JSON.stringify(excluded)}, ACTIVE_MODULE_ROUTES = [];`;
      }
      if (id === "\0local-tools-api") {
        return `export const api = { kind: ${JSON.stringify(kind)}, frame: null };`;
      }
      if (id === "\0local-tools-store") {
        const app = appPending ? null : { brandId: brandId ?? null };
        return `export const store = { get: () => ({ app: ${JSON.stringify(app)} }) };`;
      }
      if (id === "\0local-tools-registry") {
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

const windows = { kind: "desktop", platform: "Win32" } as const;
const cases: { name: string; fixture: Fixture; expected: LocalTool[] }[] = [
  {
    name: "personal desktop backup with retained controls",
    fixture: { ...windows, profile: "controller", backup: "1", home: "1", keys: "1", palette: "1" },
    expected: ["ui.backup", "ui.home", "ui.keys", "ui.palette"],
  },
  { name: "backup strict flag", fixture: { ...windows, backup: "true" }, expected: [] },
  { name: "backup web", fixture: { backup: "1" }, expected: [] },
  { name: "backup agent", fixture: { ...windows, profile: "agent", backup: "1" }, expected: [] },
  { name: "backup excluded shell", fixture: { ...windows, backup: "1", excluded: ["core.ui-shell"] }, expected: [] },
  { name: "backup excluded controller", fixture: { ...windows, backup: "1", excluded: ["core.controller"] }, expected: [] },
  { name: "backup runtime brand", fixture: { ...windows, backup: "1", brandId: "fixture" }, expected: [] },
  { name: "backup pending app identity", fixture: { ...windows, backup: "1", appPending: true }, expected: [] },
  { name: "backup missing Web Crypto", fixture: { ...windows, backup: "1", noCrypto: true }, expected: [] },
  ...(["__RETE_MANAGED_QUALITY__", "__RETE_BRANDING__", "__RETE_OTP_POLICY__", "__RETE_APP_LOCK_MS__"] as const)
    .map(policy => ({
      name: `backup with ${policy} retains home`,
      fixture: { ...windows, backup: "1", home: "1", policy },
      expected: ["ui.home"] as LocalTool[],
    })),
  { name: "web opt-in", fixture: { platform: "Win32", home: "1", keys: "1" }, expected: ["ui.home"] },
  { name: "palette-only web opt-in", fixture: { palette: "1" }, expected: ["ui.palette"] },
  {
    name: "controller profile with all local tools",
    fixture: { ...windows, profile: "controller", home: "1", keys: "1", palette: "1" },
    expected: ["ui.home", "ui.keys", "ui.palette"],
  },
  { name: "palette requires explicit opt-in", fixture: { palette: "0" }, expected: [] },
  { name: "default web build", fixture: {}, expected: [] },
  { name: "default Windows build", fixture: windows, expected: [] },
  { name: "Windows opt-in", fixture: { ...windows, home: "1", keys: "1" }, expected: ["ui.home", "ui.keys"] },
  {
    name: "controller profile with presets only",
    fixture: { ...windows, profile: "controller", home: "0", keys: "1" },
    expected: ["ui.keys"],
  },
  {
    name: "Linux desktop",
    fixture: { ...windows, platform: "Linux x86_64", home: "1", keys: "1" },
    expected: ["ui.home"],
  },
  {
    name: "Windows backend without desktop build",
    fixture: { ...windows, desktopBuild: false, keys: "1" },
    expected: [],
  },
  { name: "excluded web owner", fixture: { home: "1", palette: "1", excluded: ["console.web"] }, expected: [] },
  {
    name: "web owner disabled by default",
    fixture: { palette: "1", inactiveOwner: "console.web" },
    expected: [],
  },
  {
    name: "excluded desktop shell",
    fixture: { ...windows, home: "1", keys: "1", palette: "1", excluded: ["core.ui-shell"] },
    expected: [],
  },
  {
    name: "excluded controller",
    fixture: { ...windows, home: "1", keys: "1", palette: "1", excluded: ["core.controller"] },
    expected: ["ui.home", "ui.palette"],
  },
  {
    name: "controller registered but disabled by default",
    fixture: { ...windows, keys: "1", inactiveOwner: "core.controller" },
    expected: [],
  },
  {
    name: "non-interactive agent profile",
    fixture: { ...windows, profile: "agent", home: "1", keys: "1", palette: "1" },
    expected: [],
  },
  {
    name: "inactive web-console profile",
    fixture: { profile: "web-console", home: "1", palette: "1" },
    expected: [],
  },
];

for (const { name, fixture, expected } of cases) {
  test(`local-tool availability and free settings switches: ${name}`, async () => {
    const vite = await createTestServer({
      root,
      configFile: false,
      envFile: false,
      plugins: [react(), fixtureModules(fixture)],
      define: {
        "import.meta.env.RETE_DESKTOP": fixture.desktopBuild ?? fixture.kind === "desktop",
        "import.meta.env.VITE_RETE_HOME": JSON.stringify(fixture.home ?? ""),
        "import.meta.env.VITE_RETE_KEYS": JSON.stringify(fixture.keys ?? ""),
        "import.meta.env.VITE_RETE_PALETTE": JSON.stringify(fixture.palette ?? ""),
        "import.meta.env.VITE_RETE_BACKUP": JSON.stringify(fixture.backup ?? ""),
        ...(fixture.policy ? { [fixture.policy]: "false" } : {}),
      },
      appType: "custom",
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      Object.defineProperty(globalThis, "crypto", {
        value: fixture.noCrypto ? undefined : webcrypto,
        configurable: true,
      });
      Object.defineProperty(globalThis, "navigator", {
        value: { platform: fixture.platform ?? "Linux x86_64", userAgent: "" },
        configurable: true,
      });
      const { localToolAvailable, localToolEnabled } = await vite.ssrLoadModule("/src/modules/local-tools.ts") as
        typeof import("../src/modules/local-tools.ts");
      const { LocalToolSettings } = await vite.ssrLoadModule("/src/components/LocalToolSettings.tsx") as
        typeof import("../src/components/LocalToolSettings.tsx");

      for (const [tool] of controls) {
        assert.equal(localToolAvailable(tool), expected.includes(tool), tool);
        assert.equal(localToolEnabled(tool), tool !== "ui.backup" && expected.includes(tool), tool);
      }

      for (const lang of ["en", "ko"] as const) {
        const markup = renderToStaticMarkup(createElement(LocalToolSettings, { lang }));
        const switches = [...markup.matchAll(/<[^>]+\brole="switch"[^>]*>/g)].map(([tag]) => tag);
        assert.equal(switches.length, expected.length, lang);
        for (const [tool, testId] of controls) {
          assert.equal(markup.includes(`data-testid="${testId}"`), expected.includes(tool), `${lang}: ${tool}`);
        }
        for (const toggle of switches) {
          assert.doesNotMatch(toggle, /\sdisabled(?:=|\s|\/?>)|\saria-disabled="true"/);
          if (toggle.includes('data-testid="local-tool-backup"')) {
            assert.doesNotMatch(toggle, /\s(?:checked=""|aria-checked="true")/);
          } else {
            assert.match(toggle, /\s(?:checked=""|aria-checked="true")/);
          }
        }
        assert.doesNotMatch(markup, /data-paid-product|data-entitlement/);
      }
    } finally {
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (cryptoDescriptor) Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
      else Reflect.deleteProperty(globalThis, "crypto");
      await vite.close();
    }
  });
}

test("local-tool candidates stay free, non-advertised, and outside production registration", () => {
  const seed = JSON.parse(readFileSync(new URL("../../crates/rete-module/seeds/ux-candidates.json", import.meta.url), "utf8"));

  const expectedCandidates: [string, number][] = [["ui.home", 143], ["ui.keys", 133], ["ui.palette", 126]];
  for (const [id, github] of expectedCandidates) {
    const candidates = seed.candidates.filter((entry: { module: { id: string } }) => entry.module.id === id);
    assert.equal(candidates.length, 1, id);
    const [candidate] = candidates;
    assert.equal(candidate.github, github, id);
    assert.equal(candidate.status, "candidate", id);
    assert.equal(candidate.tier, "free", id);
    assert.equal(candidate.module.entitlement, null, id);
    assert.equal(candidate.module.default_enabled, false, id);
    assert.deepEqual(candidate.module.advertised_actions, { host: [], controller: [] }, id);
    assert.deepEqual(candidate.module.session_modes, [], id);
    assert.equal(candidate.module.protocol, null, id);
    assert.ok(!REGISTRY.some((manifest) => manifest.id === id), id);
    assert.ok(!APP_REGISTRY.some((module) => module === id), id);
    assert.ok(!MODULE_UI_REGISTRY.some((entry) => entry.module === id), id);
  }
});
