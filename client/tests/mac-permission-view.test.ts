import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/MacPermissionCheck.tsx";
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
        name: "mac-permission-ssr-locale",
        transform(source, id) {
          if (!id.endsWith("/src/lib/i18n.ts")) return;
          // The desktop locale hooks lack a server snapshot. Use the same locale for static rendering.
          return source.replaceAll(
            "useSyncExternalStore(subscribe, getLang)",
            "useSyncExternalStore(subscribe, getLang, getLang)",
          );
        },
      },
    ],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/MacPermissionCheck.tsx") as typeof View;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof I18n;
});

after(async () => {
  await vite?.close();
});

for (const { lang, action, scope, restriction } of [
  {
    lang: "en", action: "Check permissions",
    scope: "aren’t sent to your organization", restriction: "blocks remote input",
  },
  {
    lang: "ko", action: "권한 확인",
    scope: "조직에 전송되지 않습니다", restriction: "원격 입력이 제한됩니다",
  },
] as const) {
  test(`macOS permission check starts idle with accessible ${lang} guidance`, () => {
    i18n.setLang(lang);
    let calls = 0;
    let reviewCalls = 0;
    const check = async () => {
      calls++;
      return { screen: true, input: true };
    };
    const onReview: NonNullable<Parameters<typeof view.MacPermissionCheck>[0]["onReview"]> = async () => {
      reviewCalls++;
    };
    for (const viewOnly of [true, false]) {
      const html = renderToStaticMarkup(createElement(view.MacPermissionCheck, { check, viewOnly, onReview }));
      assert.match(html, /<button\b[^>]*type="button"[^>]*data-testid="mac-permission-check"[^>]*>/);
      assert.doesNotMatch(html, /\bdisabled=|mac-permission-result|mac-review-(screen|input)|mac-permission-review-hint|<time\b/);
      assert.match(html, /role="status" aria-atomic="true"/);
      assert.ok(html.includes(action));
      assert.ok(html.includes(scope));
      assert.equal(html.includes(restriction), viewOnly);
    }
    assert.equal(calls, 0);
    assert.equal(reviewCalls, 0);
  });
}
