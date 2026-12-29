import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/TailscalePicker.tsx";
import { createTestServer } from "./vite-test-cache.ts";

test("closed picker renders localized discovery without looking up or applying addresses", async () => {
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { TailscalePicker } = await vite.ssrLoadModule("/src/components/TailscalePicker.tsx") as typeof View;
    for (const [lang, label] of [["en", "Find Tailscale devices"], ["ko", "Tailscale 기기 찾기"]] as const) {
      const html = renderToStaticMarkup(createElement(TailscalePicker, {
        lang,
        address: "private.invalid:41641",
        lookup: async () => assert.fail("Rendering must not query peers"),
        onApply: () => assert.fail("Rendering must not apply an address"),
      }));
      assert.match(html, /<button[^>]+type="button"[^>]+aria-expanded="false"/);
      assert.ok(html.includes(label));
      assert.doesNotMatch(html, /private\.invalid|<input|<select|tailscale-apply/);
    }
  } finally {
    await vite.close();
  }
});
