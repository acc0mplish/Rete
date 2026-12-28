import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { PolicyPreviewItem } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/PolicyRuleSources.tsx";

let vite: ViteDevServer | undefined;
let view: typeof View;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/PolicyRuleSources.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

const reported: PolicyPreviewItem = {
  id: "reported", generation: 1, groupId: "group-a",
  organization: "allow", group: "approval_required", device: "approval_required",
  proposed: "approval_required", conflict: true, local: "deny", effective: "deny",
  observation: { version: 42, receivedAt: "2026-12-27T00:26:00.123Z" },
};

const unreported: PolicyPreviewItem = {
  id: "unreported", generation: 1, groupId: null,
  organization: "allow", group: null, device: null,
  proposed: "allow", conflict: false, local: "unknown", effective: "unknown",
};

function visibleText(html: string) {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

test("shows every winning source in Korean and explains the reported local denial", () => {
  const html = renderToStaticMarkup(createElement("dl", null,
    createElement(view.PolicyRuleSourceFields, { item: reported })));
  assert.match(html, /<dt[^>]*>결정 출처<\/dt>/);
  const sources = html.match(/<dd\b[^>]*data-testid="policy-sources"[^>]*>(.*?)<\/dd>/s);
  assert.ok(sources);
  assert.equal(visibleText(sources[1]), "그룹 · 기기");
  const gap = html.match(/<dd\b[^>]*data-testid="policy-local-gap"[^>]*>(.*?)<\/dd>/s);
  assert.ok(gap);
  assert.match(visibleText(gap[1]), /로컬\s*거부/);
  assert.match(visibleText(gap[1]), /초안/);
  assert.doesNotMatch(html, /<(button|input|textarea|form|select)\b|contenteditable=/i);
});

test("shows the draft source without a local denial gap for an unreported device", () => {
  const html = renderToStaticMarkup(createElement("dl", null,
    createElement(view.PolicyRuleSourceFields, { item: unreported })));
  assert.match(html, /data-testid="policy-sources"[^>]*>\s*조직\s*<\/dd>/);
  assert.doesNotMatch(html, /data-testid="policy-local-gap"/);
});

test("keeps the supplied filter selected and counts local denial gaps across all results", () => {
  const items = [reported, unreported];
  for (const value of ["multiple", "localDeny"] as const) {
    const html = renderToStaticMarkup(createElement(view.PolicySourceFilter, {
      items, value,
      onChange: () => assert.fail("render must not change the selected filter"),
    }));
    assert.match(html, /<label\b[^>]*class="[^"]*\brm-policy-results-filter\b/);
    const select = html.match(/<select\b[^>]*data-testid="policy-source-filter"[^>]*>(.*?)<\/select>/s);
    assert.ok(select);
    const options = Array.from(select[1].matchAll(/<option value="([^"]+)"([^>]*)>(.*?)<\/option>/g));
    assert.deepEqual(options.map((option) => [option[1], option[3]]), [
      ["all", "전체"], ["organization", "조직"], ["group", "그룹"],
      ["device", "기기"], ["multiple", "여러 출처"], ["localDeny", "로컬 거부 차이"],
    ]);
    assert.deepEqual(options.filter((option) => /\bselected=""/.test(option[2])).map((option) => option[1]), [value]);

    const copy = visibleText(html.replace(select[0], ""));
    assert.match(copy, /거부.*승인 필요.*허용/);
    assert.match(copy, /(?:여러|복수|둘 이상|두 개 이상).*출처|출처.*(?:여러|복수|둘 이상|두 개 이상|동시)/);
    assert.match(copy, /전체.*로컬\s*거부.*1\s*대/);
    assert.match(copy, /실제 집행.*실행 가능.*원인.*확인할 수 없/);
    assert.equal((html.match(/<select\b/g) ?? []).length, 1);
    assert.doesNotMatch(html, /<(button|input|textarea|form)\b|contenteditable=/i);
  }
});
