import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestServer } from "./vite-test-cache.ts";
import { exerciseSessionSupport } from "./browser/session-support.js";

test("managed support lifecycle uses the actual store with controlled receipts", async (t) => {
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, envDir: false,
    appType: "custom", server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "support-store-fixture", enforce: "pre",
      resolveId(id, importer) {
        if (importer?.includes("/src/lib/") && id === "./api") return "\0support-api";
        if (importer?.endsWith("/src/lib/store.ts") && id === "./tab-close") return "\0support-tabs";
      },
      load(id) {
        if (id === "\0support-api") return 'export const api = { kind: "web" };';
        if (id === "\0support-tabs") return "export const tabsEnabled = () => true;";
      },
    }],
  });
  t.after(() => vite.close());
  const { store } = await vite.ssrLoadModule("/src/lib/store.ts");
  await exerciseSessionSupport(store, assert.ok);
});
