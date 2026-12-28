import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { GroupPolicyCounts } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/GroupPolicySummary.tsx";

let vite: ViteDevServer;
let view: typeof View;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupPolicySummary.tsx") as typeof View;
});

after(async () => { await vite?.close(); });

function render(counts: GroupPolicyCounts) {
  return renderToStaticMarkup(createElement(view.GroupPolicySummary, { counts }));
}

test("renders each module's match, difference, and unknown device counts", () => {
  const html = render({
    terminal: { same: 1_002, different: 2, unknown: 3 },
    clipboard: { same: 4, different: 5, unknown: 998 },
  });

  assert.match(html, /^<div class="rm-group-policy" data-testid="group-policy-summary">/);
  assert.match(html, /<dl aria-label="터미널"><div><dt>일치<\/dt><dd>1,002대<\/dd><\/div><div><dt>차이<\/dt><dd>2대<\/dd><\/div><div><dt>미확인<\/dt><dd>3대<\/dd><\/div><\/dl>/);
  assert.match(html, /<dl aria-label="클립보드"><div><dt>일치<\/dt><dd>4대<\/dd><\/div><div><dt>차이<\/dt><dd>5대<\/dd><\/div><div><dt>미확인<\/dt><dd>998대<\/dd><\/div><\/dl>/);
  assert.doesNotMatch(html, /<p\b/);
});

test("shows all six zero counts for an empty group", () => {
  const zero = { same: 0, different: 0, unknown: 0 };
  const html = render({ terminal: zero, clipboard: zero });
  assert.equal([...html.matchAll(/<dd>0대<\/dd>/g)].length, 6);
});
