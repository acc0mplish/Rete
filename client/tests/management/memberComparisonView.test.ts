import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { MemberScopeItem } from "../../src/components/management/contracts.ts";

let vite: ViteDevServer | undefined;
let MemberComparison: typeof import("../../src/components/management/MemberComparison.tsx").MemberComparison;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ MemberComparison } = await vite.ssrLoadModule("/src/components/management/MemberComparison.tsx"));
});

after(async () => { await vite?.close(); });

test("SSR renders two blank member selectors with distinct, escaped member IDs and no results", () => {
  const items: readonly MemberScopeItem[] = [
    { id: "관리자 & A", label: "같은 <b>이름</b> &", role: "admin", siteIds: null },
    { id: '열람자 "B"', label: "같은 <b>이름</b> &", role: "viewer", siteIds: ["site-one"] },
  ];
  const sites = new Map([["site-one", "초기 결과에 나오면 안 되는 사업장"]]);
  const html = renderToStaticMarkup(createElement(MemberComparison, { items, sites }));

  assert.match(html, /data-testid="member-comparison"/);
  assert.match(html, /class="[^"]*\bmember-comparison\b/);
  assert.match(html, /사업장 열람 범위 비교/);
  assert.match(html, /현재 페이지/);
  assert.match(html, /전체 배정/);
  assert.match(html, /원격 제어 권한/);
  assert.match(html, /data-testid="member-compare-reset"/);

  const labels = new Set<string>();
  for (const side of ["left", "right"]) {
    const control = html.match(new RegExp(
      `<select\\b([^>]*\\bdata-testid="member-compare-${side}"[^>]*)>([\\s\\S]*?)</select>`,
    ));
    assert.ok(control, `missing ${side} select`);
    const id = control[1].match(/\sid="([^"]+)"/)?.[1];
    const label = [...html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)].find(
      ([, attributes, content]) => content.includes(control[0]) ||
        (id !== undefined && attributes.includes(`for="${id}"`)),
    );
    assert.ok(label, `missing label for ${side} select`);
    const labelText = label[2].replace(control[0], "").trim();
    assert.ok(labelText, `empty label for ${side} select`);
    labels.add(labelText);

    const options = [...control[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)];
    assert.deepEqual(options.map(([, attributes]) => attributes.match(/\svalue="([^"]*)"/)?.[1]), [
      "", "관리자 &amp; A", "열람자 &quot;B&quot;",
    ]);
    assert.match(options[0][1], /\sselected=""/);
    for (const [, attributes, label] of options.slice(1)) {
      assert.doesNotMatch(attributes, /\s(?:selected|disabled)(?:\s|=|$)/);
      assert.match(label, /같은 &lt;b&gt;이름&lt;\/b&gt; &amp;/);
    }
    assert.match(options[1][2], /관리자/);
    assert.match(options[2][2], /기기 조회자/);
  }
  assert.equal(labels.size, 2);
  assert.doesNotMatch(html, /<b>이름<\/b>/);
  assert.doesNotMatch(html, /data-testid="member-compare-(common|leftOnly|rightOnly)"/);
  assert.doesNotMatch(html, /초기 결과에 나오면 안 되는 사업장/);
});
