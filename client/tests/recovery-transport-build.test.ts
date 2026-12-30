import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("../src/modules/recovery-entry.ts", import.meta.url));

test("synthetic recovery entry excludes the transport by default", async () => {
  for (const enabled of [false, true]) {
    const result = await build({
      root, configFile: false, envFile: false, publicDir: false, logLevel: "silent",
      define: { "import.meta.env.VITE_RETE_RECOVERY_SYNTHETIC": JSON.stringify(enabled ? "1" : "") },
      build: {
        write: false,
        lib: { entry, formats: ["es"], fileName: "recovery-entry" },
      },
    });
    const chunks = (Array.isArray(result) ? result : [result]).flatMap(output => {
      assert.ok("output" in output);
      return output.output.filter(chunk => chunk.type === "chunk");
    });
    const main = chunks.find(chunk => chunk.isEntry);
    assert.ok(main);
    assert.equal(main.dynamicImports.length, enabled ? 1 : 0);
    const modules = chunks.flatMap(chunk => Object.keys(chunk.modules)).map(id => id.replaceAll("\\", "/"));
    for (const name of ["transport", "session", "window"]) {
      assert.equal(modules.some(id => id.endsWith(`/src/lib/recovery-${name}.ts`)), enabled, name);
    }
    assert.equal(chunks.length, enabled ? 2 : 1);
  }
});
