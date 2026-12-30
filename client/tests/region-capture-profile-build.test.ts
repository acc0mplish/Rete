import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const client = fileURLToPath(new URL("../", import.meta.url));
const captureSources = [
  "/src/components/RegionCapture.tsx",
  "/src/components/RegionCaptureBoundary.tsx",
  "/src/components/SessionRegionCapture.tsx",
  "/src/lib/region-capture-session.ts",
  "/src/lib/region-capture.ts",
  "/src/lib/capture-access.ts",
  "/src/lib/capture-annotation.ts",
];

if (import.meta.main) test("real Vite entry retains capture implementation and CSS only in opt-in builds", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-region-capture-build-"));
  const keys = ["TAURI_ENV_PLATFORM", "RETE_PROFILE", "VITE_RETE_REGION_CAPTURE", "VITE_RETE_LOCAL_CAPTURE"];
  const original = keys.map(key => [key, process.env[key]] as const);
  try {
    process.env.TAURI_ENV_PLATFORM = "darwin";
    for (const [profile, region, local, enabled] of [
      ["full", undefined, undefined, false], ["full", "1", "0", true],
      ["controller", "0", "1", true], ["controller", "0", "0", false],
      ["full", "true", "1 ", false],
      ...["agent", "relay", "web-console"].map(
        profile => [profile, "1", "1", false] as const),
    ] as const) {
      process.env.RETE_PROFILE = profile;
      if (region === undefined) delete process.env.VITE_RETE_REGION_CAPTURE;
      else process.env.VITE_RETE_REGION_CAPTURE = region;
      if (local === undefined) delete process.env.VITE_RETE_LOCAL_CAPTURE;
      else process.env.VITE_RETE_LOCAL_CAPTURE = local;
      const result = await build({
        root: client, configFile: join(client, "vite.config.ts"), publicDir: false, cacheDir,
        logLevel: "error",
        build: {
          write: false,
          minify: false,
        },
      });
      const files = (Array.isArray(result) ? result : [result]).flatMap(output => {
        assert.ok("output" in output);
        return output.output;
      });
      const chunks = files.filter((file) => file.type === "chunk");
      const entry = chunks.filter(chunk => chunk.isEntry);
      assert.deepEqual(entry.map(chunk => chunk.facadeModuleId), [join(client, "index.html")]);
      const sources = chunks.flatMap((chunk) => chunk.moduleIds).map((id) => id.replaceAll("\\", "/"));
      for (const source of captureSources) {
        assert.equal(sources.some((id) => id.endsWith(source)), enabled, `${source} enabled=${enabled}`);
      }
      const css = files.filter((file) => file.type === "asset" && file.fileName.endsWith(".css"));
      assert.equal(css.some((file) => String(file.source).includes(".rete-region-capture")), enabled);
      assert.equal(chunks.some((chunk) => chunk.code.includes("Synthetic capture preview")), enabled);
      assert.equal(css.some((file) => String(file.source).includes(".session-region-capture")), enabled);
    }
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(cacheDir, { recursive: true, force: true });
  }
});

export async function buildRegionCaptureFixture(included: boolean, cacheDir?: string) {
  const result = await build({
    root: client, configFile: false, base: "./",
    oxc: { jsx: { runtime: "automatic" } },
    envFile: false, publicDir: false, logLevel: "silent", cacheDir,
    define: {
      "import.meta.env.RETE_DESKTOP": "false",
      "import.meta.env.RETE_REGION_CAPTURE_INCLUDED": JSON.stringify(included),
    },
    plugins: [{
      name: "synthetic-region-capture-session-backend",
      enforce: "pre",
      resolveId(id) {
        if (id === "./backend/web" || id === "./backend/tauri" || id === "./riv-module.ts" ||
            id === "virtual:rete-module-routes") {
          return "\0region-capture-session-fixture:" + id;
        }
      },
      load(id) {
        if (id === "\0region-capture-session-fixture:virtual:rete-module-routes") return `
          export const BUILD_PROFILE = "full";
          export const EXCLUDED_MODULE_IDS = [];
          export const ACTIVE_MODULE_ROUTES = [];
        `;
        if (id === "\0region-capture-session-fixture:./riv-module.ts") return "export const rivBackend = null;";
        if (id === "\0region-capture-session-fixture:./backend/tauri") return `
          export function tauriBackend() { throw new Error("Unexpected desktop backend"); }
        `;
        if (id !== "\0region-capture-session-fixture:./backend/web") return;
        return `
          const listen = () => () => {};
          export const webBackend = () => ({
            kind: "web", frame: null,
            loadDevices: async () => [], loadWallpaper: async () => "smoke",
            appInfo: async () => ({ lang: document.documentElement.lang, server: "synthetic" }),
            serverStatus: async () => ({ state: "connecting" }),
            onServerStatus: listen, onHostOnline: listen, onLangChanged: listen,
            onWindowFullscreenExit: listen, watchDevices: listen,
          });
        `;
      },
    }],
    build: {
      write: false, modulePreload: false, cssCodeSplit: false, reportCompressedSize: false,
      rolldownOptions: { input: "tests/browser/region-capture-session.js",
        output: { entryFileNames: "fixture.js", assetFileNames: "assets/[name]-[hash][extname]" } },
    },
  });
  assert.ok("output" in result);
  const outputs = result.output;
  const chunks = outputs.filter(item => item.type === "chunk");
  const entry = chunks.find(chunk => chunk.isEntry && chunk.fileName === "fixture.js");
  assert.ok(entry);
  const modules = (chunk: (typeof chunks)[number]) => Object.keys(chunk.modules).map(id => id.replaceAll("\\", "/"));
  assert.ok(chunks.some(chunk => modules(chunk).some(id => id.endsWith("/src/App.tsx"))));

  for (const suffix of ["/SessionRegionCapture.tsx", "/RegionCaptureBoundary.tsx", "/RegionCapture.tsx"]) {
    assert.equal(chunks.some(chunk => modules(chunk).some(id => id.endsWith(suffix))), included, suffix);
  }
  for (const selector of [".session-region-capture", ".rete-region-capture"]) {
    assert.equal(outputs.some(item => item.type === "asset" && item.fileName.endsWith(".css")
      && String(item.source).includes(selector)), included, selector);
  }
  return outputs;
}
