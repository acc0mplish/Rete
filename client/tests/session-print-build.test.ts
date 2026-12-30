import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const client = fileURLToPath(new URL("../", import.meta.url));
const printSources = [
  "/src/modules/entries/printer-redirection.tsx",
  "/src/components/SessionPrint.tsx",
  "/src/lib/session-print.ts",
  "/src/lib/session-print-policy.ts",
  "/src/lib/print-receipt.ts",
  "/src/lib/print-exchange.ts",
  "/src/lib/print-handoff.ts",
];

test("real Vite entry retains print implementation and CSS only in opt-in builds", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "rete-print-build-"));
  try {
    for (const enabled of [false, true]) {
      const result = await build({
        root: client, configFile: false, envFile: false, publicDir: false, cacheDir,
        logLevel: "error", css: { postcss: { plugins: [] } },
        oxc: { jsx: { runtime: "automatic" } },
        define: { "import.meta.env.VITE_RETE_LOCAL_PRINT": enabled ? JSON.stringify("1") : "undefined" },
        build: {
          write: false,
          minify: false,
          lib: { entry: join(client, "src/modules/print-entry.ts"), formats: ["es"], fileName: "print-entry" },
        },
      });
      const files = (Array.isArray(result) ? result : [result]).flatMap(output => output.output);
      const chunks = files.filter(file => file.type === "chunk");
      const entry = chunks.find(chunk => chunk.isEntry);
      assert.ok(entry?.exports.includes("loadSessionPrint"));
      const sources = chunks.flatMap(chunk => chunk.moduleIds).map(id => id.replaceAll("\\", "/"));
      for (const source of printSources) {
        assert.equal(sources.some(id => id.endsWith(source)), enabled, source);
      }
      const css = files.filter(file => file.type === "asset" && file.fileName.endsWith(".css"));
      assert.equal(css.some(file => String(file.source).includes(".session-print")), enabled);
      assert.equal(chunks.some(chunk => chunk.code.includes("Release one copy")), enabled);
      for (const name of ["createPrintResponder", "createPrintHandoff"]) {
        assert.equal(chunks.some(chunk => chunk.exports.includes(name)), enabled, name);
      }
      assert.equal(entry.dynamicImports.length > 0, enabled);
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
