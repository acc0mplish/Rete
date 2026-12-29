import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("../src/modules/browser-file-drop-entry.ts", import.meta.url));
const input = "browser-file-drop-profile";
const virtual = "\0" + input;
const flag = "import.meta.env.VITE_RETE_BROWSER_FILE_DROP";

for (const value of [undefined, "0", "1"]) {
  test(`browser drop Vite graph with flag ${value ?? "unset"}`, async () => {
    const result = await build({
      root, configFile: false, envFile: false, publicDir: false, logLevel: "silent",
      define: { [flag]: value === undefined ? "undefined" : JSON.stringify(value) },
      oxc: { jsx: { runtime: "automatic" } },
      plugins: [{
        name: input,
        resolveId: id => id === input ? virtual : undefined,
        load: id => id === virtual
          ? `import { loadBrowserFileDrop } from ${JSON.stringify(entry)};
             globalThis.browserDropLoader = loadBrowserFileDrop;`
          : undefined,
      }],
      build: {
        write: false, modulePreload: false, reportCompressedSize: false,
        rolldownOptions: { input },
      },
    });
    const outputs = [result].flat().flatMap(group => "output" in group ? group.output : []);
    assert.ok(outputs.length);
    const modules = outputs.flatMap(item => item.type === "chunk" ? Object.keys(item.modules) : [])
      .map(id => id.replaceAll("\\", "/"));
    for (const suffix of ["/BrowserFileDrop.tsx", "/browser-file-drop.ts", "/transfer-queue.ts"]) {
      assert.equal(modules.some(id => id.endsWith(suffix)), value === "1", suffix);
    }
    for (const suffix of ["/SessionFileDrop.tsx", "/session-file-drop.ts", "/store.ts"]) {
      assert.ok(!modules.some(id => id.endsWith(suffix)), suffix);
    }
    assert.equal(outputs.some(item => item.type === "chunk" && item.isDynamicEntry), value === "1");
    assert.equal(outputs.some(item => item.type === "asset" && String(item.source).includes(".browser-file-drop")),
      value === "1");
  });
}
