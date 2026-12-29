import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("../src/modules/ocr-entry.ts", import.meta.url));

for (const flag of [undefined, "0", "1"]) {
  test(`compiled OCR entry graph with flag ${flag ?? "unset"}`, async () => {
    const result = await build({
      root, configFile: false, envFile: false, publicDir: false, logLevel: "silent",
      define: { "import.meta.env.VITE_RETE_SCREEN_OCR": flag === undefined ? "undefined" : JSON.stringify(flag) },
      plugins: [react(), {
        name: "ocr-profile-consumer",
        resolveId: id => id === "ocr-profile-consumer" ? "\0ocr-profile-consumer" : undefined,
        load: id => id === "\0ocr-profile-consumer"
          ? `import { loadOcrEntry } from ${JSON.stringify(entry)};
             globalThis.ocrLoader = loadOcrEntry;`
          : undefined,
      }],
      build: { write: false, modulePreload: false, rolldownOptions: { input: "ocr-profile-consumer" } },
    });
    const output = [result].flat().flatMap(item => "output" in item ? item.output : []);
    const chunks = output.flatMap(item => item.type === "chunk" ? [item] : []);
    const entries = chunks.filter(chunk => chunk.isEntry);
    assert.equal(entries.length, 1);
    assert.match(entries[0].code, /ocrLoader/);
    for (const name of [
      "components/ScreenOcrBoundary.tsx", "components/ScreenOcr.tsx",
      "lib/screen-ocr.ts", "lib/ocr-result.ts", "lib/ocr-policy.ts", "lib/ocr-profile.ts",
    ]) {
      const owners = chunks.filter(chunk => Object.keys(chunk.modules)
        .some(id => id.replaceAll("\\", "/").endsWith("/" + name)));
      assert.equal(owners.length > 0, flag === "1", name);
      assert.ok(owners.every(chunk => !chunk.isEntry), name);
    }
    assert.equal(output.some(item => item.type === "asset" &&
      String(item.source).includes(".rete-screen-ocr")), flag === "1");
    assert.equal(entries[0].dynamicImports.length > 0, flag === "1");
  });
}
