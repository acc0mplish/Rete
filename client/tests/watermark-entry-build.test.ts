import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("../src/modules/watermark-entry.ts", import.meta.url));
const flagName = "import.meta.env.VITE_RETE_SESSION_WATERMARK_PREVIEW";
const dedicatedSources = [
  "/src/components/WatermarkStatus.tsx",
  "/src/components/watermarkStatus.css",
  "/src/lib/watermark-status.ts",
  "/src/lib/session-watermark.ts",
];

test("Vite links watermark status code and inline styles only with explicit opt-in", async () => {
  for (const flag of [undefined, "0", "true", "1"]) {
    const enabled = flag === "1";
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      publicDir: false,
      logLevel: "error",
      css: { postcss: { plugins: [] } },
      oxc: { jsx: { runtime: "automatic" } },
      define: { [flagName]: flag === undefined ? "undefined" : JSON.stringify(flag) },
      build: {
        write: false,
        minify: false,
        lib: { entry, formats: ["es"], fileName: "watermark-entry" },
      },
    });
    const files = (Array.isArray(result) ? result : [result]).flatMap(output => {
      assert.ok("output" in output);
      return output.output;
    });
    const chunks = files.filter(file => file.type === "chunk");
    const entryChunk = chunks.find(chunk => chunk.isEntry);
    assert.ok(entryChunk?.exports.includes("loadWatermarkEntry"));
    assert.equal(entryChunk.dynamicImports.length > 0, enabled, String(flag));

    const sources = chunks.flatMap(chunk => chunk.moduleIds).map(id =>
      id.replaceAll("\\", "/").split("?")[0]);
    for (const source of dedicatedSources) {
      assert.equal(sources.some(id => id.endsWith(source)), enabled, source);
    }
    const emitted = files.map(file => file.type === "chunk" ? file.code : String(file.source)).join("\n");
    for (const marker of [
      ".watermark-status-panel",
      "Synthetic watermark preview",
      "This session has no verified watermark entitlement.",
    ]) {
      assert.equal(emitted.includes(marker), enabled, marker);
    }
    if (!enabled) {
      assert.equal(files.length, 1);
      assert.equal(chunks.length, 1);
      assert.equal(entryChunk.imports.length, 0);
    }
  }
});
