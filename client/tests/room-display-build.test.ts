import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

test("room display code and styles are omitted from the default entry build", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-room-display-build-"));
  try {
    for (const included of [false, true]) {
      const result = await build({
        root, configFile: false, envFile: false, publicDir: false, cacheDir, logLevel: "silent",
        define: { "import.meta.env.VITE_RETE_ROOM_DISPLAY_SYNTHETIC": included ? '"1"' : "undefined" },
        css: { postcss: { plugins: [] } },
        oxc: { jsx: { runtime: "automatic" } },
        build: {
          write: false, target: "es2023",
          lib: { entry: join(root, "src/modules/room-display-entry.ts"), formats: ["es"] },
        },
      });
      const items = (Array.isArray(result) ? result : [result]).flatMap(output => {
        assert.ok("output" in output);
        return output.output;
      });
      const chunks = items.filter(item => item.type === "chunk");
      const entry = chunks.find(chunk => chunk.isEntry);
      assert.ok(entry);
      const modules = chunks.flatMap(chunk => Object.keys(chunk.modules))
        .map(id => id.replaceAll("\\", "/"));
      for (const path of [
        "components/RoomDisplay.tsx", "lib/room-display-owner.ts", "lib/room-display-channel.ts",
        "lib/room.ts", "lib/room-reader.ts", "lib/room-fanout.ts",
      ]) {
        assert.equal(modules.some(id => id.endsWith("/src/" + path)), included, path);
      }
      const stylesheet = items.some(item =>
        item.type === "asset" && item.fileName.endsWith(".css") && String(item.source).includes(".room-display"));
      assert.equal(stylesheet, included);
      if (!included) {
        assert.equal(chunks.length, 1);
        assert.deepEqual(entry.dynamicImports, []);
        const url = "data:text/javascript," + encodeURIComponent(entry.code);
        assert.equal(await (await import(url)).loadRoomDisplay({}), null);
      }
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
