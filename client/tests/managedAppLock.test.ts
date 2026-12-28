import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/ManagedAppLock.tsx";
import type * as I18n from "../src/lib/i18n.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;
let i18n: typeof I18n;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [
      react(),
      {
        name: "managed-app-lock-ssr",
        transform(source, id) {
          if (id.endsWith("/src/lib/i18n.ts")) {
            return source.replaceAll(
              "useSyncExternalStore(subscribe, getLang)",
              "useSyncExternalStore(subscribe, getLang, getLang)",
            );
          }
        },
      },
    ],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/ManagedAppLock.tsx") as typeof View;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof I18n;
});

after(async () => {
  await vite?.close();
});

function renderLocked(idleMs: number): string {
  let childRenders = 0;
  function PrivateHome() {
    childRenders += 1;
    return createElement("main", null, "private-address-book private-history");
  }

  const html = renderToStaticMarkup(createElement(view.default, {
    idleMs,
    children: createElement(PrivateHome),
  }));
  assert.equal(childRenders, 0);
  assert.doesNotMatch(html, /private-address-book|private-history/);
  assert.match(html, /data-testid="app-lock-screen"/);
  return html;
}

test("managed app starts locked with localized identity prompts", () => {
  for (const [lang, title, prompt] of [
    ["en", "App locked", "Verify your identity to continue."],
    ["ko", "앱 잠김", "계속하려면 본인 확인을 진행하세요."],
  ] as const) {
    i18n.setLang(lang);
    const html = renderLocked(86_400_000);
    assert.match(html, new RegExp(`lang="${lang}"`));
    assert.equal(html.match(/<h1\b[^>]*>(.*?)<\/h1>/)?.[1], title);
    assert.ok(html.includes(prompt));
  }
});

test("managed app blocks a policy above the maximum idle limit", () => {
  i18n.setLang("en");
  const html = renderLocked(86_400_001);
  assert.match(html, /The lock policy could not be verified/);
  const unlock = html.match(/<button\b[^>]*data-testid="app-lock-unlock"[^>]*>/)?.[0];
  assert.ok(unlock);
  assert.match(unlock, /\sdisabled(?=\s|=|>)/);
});
