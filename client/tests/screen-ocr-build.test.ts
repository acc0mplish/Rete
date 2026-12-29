import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("../src/modules/ocr-entry.ts", import.meta.url));
const input = "\0ocr-profile-fixture";
const feature = "import.meta.env.VITE_RETE_SCREEN_OCR";

for (const flag of [undefined, "0", "1"]) {
  test(`OCR optional module graph with flag ${flag ?? "unset"}`, async () => {
    const result = await build({
      root, configFile: false, envFile: false, publicDir: false, logLevel: "silent",
      define: { [feature]: flag === undefined ? "undefined" : JSON.stringify(flag) },
      plugins: [react(), {
        name: "ocr-profile-fixture",
        resolveId: id => id === "ocr-profile-fixture" ? input : undefined,
        load: id => id === input
          ? `import { loadOcrEntry } from ${JSON.stringify(entry)};
             globalThis.loadSyntheticOcrFixture = loadOcrEntry;`
          : undefined,
      }],
      build: {
        write: false, modulePreload: false, reportCompressedSize: false,
        rolldownOptions: { input: "ocr-profile-fixture" },
      },
    });
    const outputs = [result].flat().flatMap(group => "output" in group ? group.output : []);
    assert.ok(outputs.length > 0);
    const modules = outputs.flatMap(item => item.type === "chunk" ? Object.keys(item.modules) : [])
      .map(id => id.replaceAll("\\", "/"));
    for (const suffix of ["/ScreenOcr.tsx", "/screen-ocr.ts", "/ocr-policy.ts", "/ocr-result.ts"]) {
      assert.equal(modules.some(id => id.endsWith(suffix)), flag === "1", suffix);
    }
    assert.equal(outputs.some(item => item.type === "asset" && typeof item.source === "string" &&
      item.source.includes(".rete-screen-ocr")), flag === "1");
    assert.equal(outputs.some(item => item.type === "chunk" && item.isDynamicEntry), flag === "1");
  });
}
