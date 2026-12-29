import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const client = fileURLToPath(new URL("../", import.meta.url));
const driver = "tests/browser/chat-profiles.js";
const privateModules = [
  "modules/entries/session-chat.tsx",
  "components/SessionChat.tsx",
  "lib/session-chat.ts",
  "lib/session-chat-policy.ts",
  "lib/session-chat-history.ts",
  "lib/session-chat-runtime.ts",
  "lib/session-chat-channel.ts",
  "lib/session-chat-port.ts",
];
const privateModule = /\/src\/(?:components\/SessionChat(?:Composer)?\.tsx|components\/sessionChat\.css|modules\/entries\/session-chat\.tsx|lib\/session-chat(?:-[^/]+)?\.ts)$/;
const uiMarkers = ["Session chat", "Chat is unavailable.", "세션 채팅", "채팅을 사용할 수 없습니다.", ".session-chat__history"];

test("desktop Vite product artifacts isolate the optional chat graph", async () => {
  const requested = process.env.RETE_CHAT_ARTIFACT_DIR;
  const root = requested ? resolve(requested) : await mkdtemp(join(tmpdir(), "rete-chat-artifacts-"));
  if (requested) await mkdir(root);

  const previous = process.env.TAURI_ENV_PLATFORM;
  process.env.TAURI_ENV_PLATFORM = "macos";
  try {
    for (const enabled of [false, true]) {
      const profile = enabled ? "enabled" : "disabled";
      const result = await build({
        root: client,
        configFile: join(client, "vite.config.ts"),
        envFile: false,
        cacheDir: join(root, ".vite-cache"),
        define: {
          "import.meta.env.VITE_RETE_SESSION_CHAT": JSON.stringify(enabled ? "1" : "0"),
          "import.meta.env.VITE_RETE_LOCAL_SNIPPETS": JSON.stringify("0"),
        },
        logLevel: "warn",
        build: {
          outDir: join(root, profile),
          manifest: true,
          reportCompressedSize: false,
          rolldownOptions: { input: [join(client, "index.html"), join(client, driver)] },
        },
      });
      const output = [result].flat().flatMap(group => "output" in group ? group.output : []);
      const chunks = output.filter(item => item.type === "chunk");
      const assets = output.filter(item => item.type === "asset");
      const entry = chunks.find(chunk => chunk.isEntry && chunk.facadeModuleId?.endsWith("/" + driver));
      assert.ok(entry, profile + " browser entry");
      assert.ok(assets.some(asset => asset.fileName === "index.html"), profile + " product HTML");
      assert.ok(assets.some(asset => asset.fileName === "module-chunks.json"), profile + " product module manifest");

      const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
      const reachable = (roots: typeof chunks, includeDynamic: boolean) => {
        const visited = new Set<(typeof chunks)[number]>();
        const pending = [...roots];
        for (const chunk of pending) {
          if (visited.has(chunk)) continue;
          visited.add(chunk);
          const edges = includeDynamic ? [...chunk.imports, ...chunk.dynamicImports] : chunk.imports;
          for (const name of edges) {
            const target = byName.get(name);
            if (target) pending.push(target);
          }
        }
        return [...visited];
      };

      const sources = (graph: typeof chunks) => graph.flatMap(chunk =>
        chunk.moduleIds.map(id => id.replaceAll("\\", "/").split("?")[0]));
      const initial = sources(reachable(chunks.filter(chunk => chunk.isEntry), false));
      const browserGraph = sources(reachable([entry], true));
      assert.ok(initial.some(id => id.endsWith("/src/main.tsx")), profile + " product shell");
      assert.ok(!initial.some(id => privateModule.test(id)), profile + " eager chat module");
      for (const name of privateModules) {
        assert.equal(browserGraph.some(id => id.endsWith("/src/" + name)), enabled, profile + " " + name);
      }
      assert.equal(chunks.some(chunk => chunk.isDynamicEntry &&
        chunk.facadeModuleId?.endsWith("/src/modules/entries/session-chat.tsx")), enabled);
      if (!enabled) assert.ok(!sources(chunks).some(id => privateModule.test(id)), "disabled chat module");

      const executableText = [
        ...chunks.map(chunk => chunk.code),
        ...assets.filter(asset => /\.(css|html)$/.test(asset.fileName)).map(asset => String(asset.source)),
      ];
      for (const marker of uiMarkers) {
        assert.equal(executableText.some(code => code.includes(marker)), enabled, profile + " " + marker);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TAURI_ENV_PLATFORM;
    else process.env.TAURI_ENV_PLATFORM = previous;
    if (!requested) await rm(root, { recursive: true, force: true });
  }
});
