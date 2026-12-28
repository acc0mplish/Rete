import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { moduleText, type ModuleMsgKey } from "../src/lib/module-i18n.ts";
import type * as View from "../src/components/RelayTrustReview.tsx";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/RelayTrustReview.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

const kinds = ["address", "replace", "unpin"] as const;
const server = "private-relay.invalid:3478";
const fingerprint = "b4".repeat(32);

for (const lang of ["en", "ko"] as const) {
  test(`relay trust review renders each ${lang} reason and a controlled, non-submitting checkbox`, () => {
    function copy(key: ModuleMsgKey): string {
      const message = moduleText(key, lang);
      assert.ok(message, `Missing ${lang} translation for ${key}`);
      return renderToStaticMarkup(message);
    }

    for (const kind of kinds) {
      for (const checked of [false, true]) {
        for (const disabled of [false, true]) {
          const props = {
            kind, lang, checked, disabled, server, fingerprint,
            onChange: () => assert.fail("Rendering must not change confirmation"),
          };
          const html = renderToStaticMarkup(createElement(view.RelayTrustReview, props));
          const reason = html.match(/<([\w-]+)\b[^>]*\bdata-testid="relay-trust-reason"[^>]*>(.*?)<\/\1>/s);
          assert.ok(reason?.[2].includes(copy(`relayReview.${kind}`)), `Missing ${kind} reason`);
          for (const other of kinds.filter((value) => value !== kind)) {
            assert.ok(!html.includes(copy(`relayReview.${other}`)), `Unexpected ${other} reason`);
          }
          assert.ok(html.includes(copy("relayReview.boundary")));

          const label = html.match(/<label\b[^>]*>(.*?)<\/label>/s);
          assert.ok(label?.[1].includes(copy("relayReview.confirm")));
          const inputs = html.match(/<input\b[^>]*>/gi) ?? [];
          assert.equal(inputs.length, 1);
          const [input] = inputs;
          assert.ok(label[1].includes(input));
          assert.match(input, /\sdata-testid="relay-trust-confirm"/);
          assert.match(input, /\stype="checkbox"/);
          assert.equal(/\schecked(?=[\s=/>])/.test(input), checked);
          assert.equal(/\sdisabled(?=[\s=/>])/.test(input), disabled);
          assert.doesNotMatch(html, /<(?:form|button)\b/i);
          assert.ok(!html.includes(server));
          assert.ok(!html.toLowerCase().includes(fingerprint));
        }
      }
    }
  });
}
