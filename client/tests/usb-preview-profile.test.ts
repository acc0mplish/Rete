import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

test("default Vite profile excludes the serial preview graph and CSS", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const mode of [undefined, "0", "1"]) {
    const result = await build({
      root, configFile: false, envFile: false, publicDir: false, logLevel: "silent",
      envPrefix: "RETE_TEST_UNUSED_",
      define: mode === undefined ? {} : { "import.meta.env.VITE_RETE_USB_SERIAL_PREVIEW": JSON.stringify(mode) },
      oxc: { jsx: { runtime: "automatic" } },
      build: {
        write: false, minify: false,
        lib: { entry: "src/modules/usb-serial-entry.ts", formats: ["es"], fileName: "serial-entry" },
        rolldownOptions: { external: [/^react(?:\/|$)/] },
      },
    });
    const files = [result].flat().flatMap(output => {
      assert.ok("output" in output);
      return output.output;
    });
    const chunks = files.filter(file => file.type === "chunk");
    const sources = chunks.flatMap(file => file.moduleIds.map(id => id.replaceAll("\\", "/")));
    const code = chunks.map(file => file.code).join("\n");
    for (const path of [
      "/components/SerialPreview.tsx", "/lib/usb-preview-policy.ts",
      "/lib/usb-passthrough.ts", "/lib/serial-instrument-session.ts", "/modules/entries/usb-passthrough.tsx",
    ]) {
      assert.equal(sources.some(source => source.endsWith(path)), mode === "1", path);
    }
    assert.equal(sources.some(source => source.includes("/tests/fixtures/")), false);
    assert.equal(code.includes("Synthetic serial preview"), mode === "1");
    assert.equal(files.some(file => file.type === "asset" && String(file.source).includes(".serial-preview")), mode === "1");
    assert.equal(chunks.some(file => file.isDynamicEntry), mode === "1");
  }
});
