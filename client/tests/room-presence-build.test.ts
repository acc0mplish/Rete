import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

test("room presence and its CSS are emitted only when explicitly included", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-room-presence-build-"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  try {
    for (const value of [undefined, "0", "1"]) {
      const enabled = value === "1";
      const result = await build({
        root, configFile: false, envFile: false, publicDir: false, cacheDir, logLevel: "silent",
        define: { "import.meta.env.VITE_RETE_ROOM_PRESENCE_SYNTHETIC": JSON.stringify(value) ?? "undefined" },
        css: { postcss: { plugins: [] } },
        oxc: { jsx: { runtime: "automatic" } },
        build: {
          write: false, target: "es2023",
          lib: { entry: join(root, "src/modules/room-presence-entry.ts"), formats: ["es"], fileName: "presence" },
        },
      });
      const outputs = Array.isArray(result) ? result : [result];
      const emitted = outputs.flatMap(output => {
        assert.ok("output" in output);
        return output.output;
      });
      const chunks = emitted.filter(item => item.type === "chunk");
      const modules = chunks.flatMap(chunk => Object.keys(chunk.modules).map(id => id.replaceAll("\\", "/")));
      const entry = chunks.find(chunk => chunk.isEntry);
      assert.ok(entry);
      assert.equal(entry.dynamicImports.length, enabled ? 2 : 0);
      assert.equal(emitted.some(item => item.type === "asset" && item.fileName.endsWith(".css")), enabled);
      for (const path of [
        "components/RoomPresence.tsx", "lib/room-presence-stream.ts", "lib/room-presence.ts",
        "lib/room-presence-ports.ts", "lib/room-cursors.ts", "lib/room-drawing.ts",
      ]) {
        assert.equal(modules.some(id => id.endsWith("/src/" + path)), enabled, path);
      }
      if (!enabled) assert.equal(emitted.length, 1);
      assert.ok(modules.every(id => !/\/src\/(host|session\/client|components\/SessionView)([/.]|$)/.test(id)));
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
