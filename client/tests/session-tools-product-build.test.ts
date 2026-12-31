import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const ocrSources = [
  "/src/lib/session-ocr-product.ts",
  "/src/lib/local-tesseract-detector.ts",
  "/src/lib/offline-ocr-provider.ts",
];
const printSources = [
  "/src/lib/session-print-product.ts",
  "/src/lib/session-print-provider.ts",
  "/src/lib/print-handoff.ts",
  "/src/lib/print-exchange.ts",
];

async function buildProduct(ocr: boolean, print: boolean, cacheDir: string) {
  const result = await build({
    root, configFile: false, base: "./",
    oxc: { jsx: { runtime: "automatic" } },
    envFile: false, publicDir: false, logLevel: "silent", cacheDir,
    worker: {
      format: "es",
      plugins: () => [{
        name: "test-mic-disabled",
        resolveId: (id: string) => id === "virtual:rete-mic-encoder" ? "qa-mic-off" : null,
        load: (id: string) => id === "qa-mic-off" ? "export class MicEncoder{}" : null,
      }],
    },
    define: {
      "import.meta.env.RETE_DESKTOP": "false",
      "import.meta.env.RETE_REGION_CAPTURE_INCLUDED": "false",
      "import.meta.env.VITE_RETE_BROWSER_FILE_DROP": '"0"',
      "import.meta.env.VITE_RETE_SCREEN_OCR": JSON.stringify(ocr ? "1" : "0"),
      "import.meta.env.VITE_RETE_LOCAL_PRINT": JSON.stringify(print ? "1" : "0"),
    },
    plugins: [{
      name: "synthetic-session-tools-backend",
      enforce: "pre",
      resolveId(id) {
        if (id === "./backend/web" || id === "./backend/tauri" || id === "./riv-module.ts" ||
            id === "virtual:rete-module-routes") {
          return "\0session-tools-fixture:" + id;
        }
      },
      load(id) {
        if (id === "\0session-tools-fixture:virtual:rete-module-routes") return `
          export const BUILD_PROFILE = "full";
          export const EXCLUDED_MODULE_IDS = [];
          export const ACTIVE_MODULE_ROUTES = [];
        `;
        if (id === "\0session-tools-fixture:./riv-module.ts") return "export const rivBackend = null;";
        if (id === "\0session-tools-fixture:./backend/tauri") return `
          export function tauriBackend() { throw new Error("Unexpected desktop backend"); }
        `;
        if (id !== "\0session-tools-fixture:./backend/web") return;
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
      rolldownOptions: {
        input: "tests/browser/session-drop-transport.js",
        output: { entryFileNames: "fixture.js", assetFileNames: "assets/[name]-[hash][extname]" },
      },
    },
  });
  assert.ok("output" in result);
  const chunks = result.output.filter(item => item.type === "chunk");
  assert.ok(chunks.some(chunk => Object.keys(chunk.modules).some(id => id.replaceAll("\\", "/").endsWith("/src/App.tsx"))));
  return chunks.flatMap(chunk => Object.keys(chunk.modules)).map(id => id.replaceAll("\\", "/"));
}

test("real App keeps OCR and print implementations out of builds where each tool is disabled", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-session-tools-build-"));
  try {
    for (const [ocr, print] of [[false, false], [true, false], [false, true]] as const) {
      const modules = await buildProduct(ocr, print, cacheDir);
      for (const source of ocrSources) {
        assert.equal(modules.some(id => id.endsWith(source)), ocr, `ocr=${ocr} print=${print} ${source}`);
      }
      for (const source of printSources) {
        assert.equal(modules.some(id => id.endsWith(source)), print, `ocr=${ocr} print=${print} ${source}`);
      }
      assert.equal(modules.some(id => id.endsWith("/src/lib/session-tool-host.ts")), ocr || print);
      if (!ocr) {
        assert.equal(modules.some(id => id.endsWith("/src/lib/session-capture-approval.ts")), false);
      }
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
