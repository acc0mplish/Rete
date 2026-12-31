import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function buildSessionFileDrop(included: boolean, cacheDir?: string, transport = false) {
  const routes = transport
    ? `[{ module: "clipboard.files", load: () => import("/src/lib/files.ts") }]`
    : "[]";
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
      "import.meta.env.VITE_RETE_BROWSER_FILE_DROP": JSON.stringify(included ? "1" : "0"),
    },
    plugins: [{
      name: "synthetic-session-file-drop-backend",
      enforce: "pre",
      resolveId(id) {
        if (id === "./backend/web" || id === "./backend/tauri" || id === "./riv-module.ts" ||
            id === "virtual:rete-module-routes") {
          return "\0session-file-drop-fixture:" + id;
        }
      },
      load(id) {
        if (id === "\0session-file-drop-fixture:virtual:rete-module-routes") return `
          export const BUILD_PROFILE = "full";
          export const EXCLUDED_MODULE_IDS = [];
          export const ACTIVE_MODULE_ROUTES = ${routes};
        `;
        if (id === "\0session-file-drop-fixture:./riv-module.ts") return "export const rivBackend = null;";
        if (id === "\0session-file-drop-fixture:./backend/tauri") return `
          export function tauriBackend() { throw new Error("Unexpected desktop backend"); }
        `;
        if (id !== "\0session-file-drop-fixture:./backend/web") return;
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
        input: transport ? "tests/browser/session-drop-transport.js" : "tests/browser/session-file-drop.js",
        output: { entryFileNames: "fixture.js", assetFileNames: "assets/[name]-[hash][extname]" },
      },
    },
  });
  assert.ok("output" in result);
  const outputs = result.output;
  const chunks = outputs.filter(item => item.type === "chunk");
  const entry = chunks.find(chunk => chunk.isEntry && chunk.fileName === "fixture.js");
  assert.ok(entry);
  const modules = (chunk: (typeof chunks)[number]) => Object.keys(chunk.modules).map(id => id.replaceAll("\\", "/"));
  assert.ok(chunks.some(chunk => modules(chunk).some(id => id.endsWith("/src/App.tsx"))));

  const startup = new Set([entry]);
  for (const chunk of startup) {
    for (const dependency of chunks.filter(candidate => chunk.imports.includes(candidate.fileName))) startup.add(dependency);
  }
  const suffixes = transport
    ? ["/SessionFileDrop.tsx", "/BrowserFileDrop.tsx"]
    : ["/SessionFileDrop.tsx", "/BrowserFileDrop.tsx", "/session-file-drop.ts", "/browser-file-drop.ts"];
  for (const suffix of suffixes) {
    const owners = chunks.filter(chunk => modules(chunk).some(id => id.endsWith(suffix)));
    assert.equal(owners.length > 0, included, suffix);
    assert.ok(owners.every(chunk => !startup.has(chunk)), suffix);
  }
  assert.equal(outputs.some(item => item.type === "asset" && item.fileName.endsWith(".css")
    && String(item.source).includes(".session-file-drop")), included);
  return outputs;
}

if (import.meta.main) {
  for (const included of [false, true]) {
    test(`real App browser file drop build, included=${included}`, () => buildSessionFileDrop(included));
  }
}
