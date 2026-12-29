import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

test("Vite includes the typed stylus entry and implementation only with explicit opt-in", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-stylus-build-"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  try {
    for (const enabled of [false, true]) {
      const result = await build({
        root, configFile: false, envFile: false, publicDir: false, cacheDir, logLevel: "silent",
        define: { "import.meta.env.VITE_RETE_STYLUS_SYNTHETIC": JSON.stringify(enabled ? "1" : "0") },
        build: {
          write: false, target: "es2023",
          lib: { entry: join(root, "src/modules/stylus-entry.ts"), formats: ["es"], fileName: "stylus-entry" },
        },
      });
      const outputs = Array.isArray(result) ? result : [result];
      const chunks = outputs.flatMap((output) => {
        assert.ok("output" in output, "Expected Vite build output");
        return output.output.filter((item) => item.type === "chunk");
      });
      assert.ok(chunks.length > 0, `No chunks for enabled=${enabled}`);
      const modules = chunks.flatMap((chunk) => Object.keys(chunk.modules))
        .map((id) => id.replaceAll("\\", "/"));
      for (const id of modules) {
        assert.doesNotMatch(id, /\/src\/(?:host|session\/client)(?:[/.]|$)/);
        assert.doesNotMatch(id, /\/src\/(?:lib\/session\.ts|components\/SessionView\.tsx)$/);
      }
      assert.ok(modules.some((id) => id.endsWith("/src/modules/stylus-entry.ts")));
      for (const path of [
        "modules/entries/stylus.ts", "lib/stylus.ts", "lib/stylus-session.ts",
        "lib/stylus-channel.ts", "lib/stylus-receiver.ts", "lib/stylus-ink.ts",
        "lib/stylus-cursor.ts",
      ]) {
        assert.equal(modules.some((id) => id.endsWith("/src/" + path)), enabled, path);
      }
      const entry = chunks.find((chunk) => chunk.isEntry);
      assert.ok(entry);
      assert.equal(entry.dynamicImports.length, enabled ? 1 : 0);
      if (!enabled) {
        assert.equal(chunks.length, 1);
        for (const chunk of chunks) {
          assert.doesNotMatch(chunk.code, /Stylus ink requires|destination-out/);
          assert.doesNotMatch(chunk.code, /\/src\/lib\/stylus-(?:ink|cursor)\.ts/);
        }
      }
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
