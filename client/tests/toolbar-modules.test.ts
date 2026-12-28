import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ModuleId } from "../src/generated/moduleRegistry.ts";
import { createTestServer } from "./vite-test-cache.ts";

const routesId = "\0toolbar-test-routes";
const entryId = "\0toolbar-test-entry";

test("toolbar availability uses registration and compiled routes without loading entries", async () => {
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: "toolbar-test-routes",
      resolveId(source) {
        if (source === "virtual:rete-module-routes") return routesId;
        if (source === "virtual:toolbar-test-entry") return entryId;
      },
      load(id) {
        if (id === entryId) return "export default {};";
        if (id !== routesId) return;
        return `
          export const BUILD_PROFILE = "web-console";
          export const EXCLUDED_MODULE_IDS = ["media.mic"];
          export let loadCalls = 0;
          export const ACTIVE_MODULE_ROUTES = ["media.mic", "media.camera"].map((module) => ({
            module,
            load() {
              loadCalls++;
              return import("virtual:toolbar-test-entry");
            },
          }));
        `;
      },
    }],
  });
  try {
    const { toolbarModuleEnabled } = await vite.ssrLoadModule("/src/components/toolbarModules.ts") as
      typeof import("../src/components/toolbarModules.ts");
    const routes = await vite.ssrLoadModule(routesId);

    assert.equal(toolbarModuleEnabled("media.camera"), true, "active route");
    assert.equal(toolbarModuleEnabled("media.mic"), false, "exclusion overrides active route");
    assert.equal(toolbarModuleEnabled("app.remote"), false, "missing compiled route");
    assert.equal(toolbarModuleEnabled("ui.branding"), false, "disabled by default");
    assert.equal(toolbarModuleEnabled("unregistered.fixture" as ModuleId), false, "missing registration");
    assert.equal(toolbarModuleEnabled("media.audio"), true, "registered non-route module");
    assert.equal(routes.loadCalls, 0, "entry loads during module evaluation or availability checks");
  } finally {
    await vite.close();
  }
});
