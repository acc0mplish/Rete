import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { GroupImpactPage } from "../../src/components/management/contracts.ts";
import type * as ImpactView from "../../src/components/management/GroupImpact.tsx";

let vite: ViteDevServer;
let view: typeof ImpactView;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)), configFile: false, appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupImpact.tsx") as typeof ImpactView;
});
after(async () => { await vite?.close(); });

const afterCounts = { inventory: 2, policy: 2, watches: 2 };
const page: GroupImpactPage = {
  scopeRevision: "synthetic-review-revision",
  siteId: "synthetic-internal-site-id",
  group: "예정 그룹",
  asOf: "2026-12-28T00:00:00.000Z",
  after: afterCounts,
  items: [
    { id: "device-z", editVersion: "a".repeat(64), changed: true, teamShares: 4,
      before: { ...afterCounts, inventory: 3, policy: 1 } },
    { id: "device-a", editVersion: "b".repeat(64), changed: true, teamShares: 0,
      before: { ...afterCounts, inventory: 4 } },
    { id: "device-equal", editVersion: "c".repeat(64), changed: true, teamShares: 0,
      before: afterCounts },
    { id: "device-unchanged", editVersion: "d".repeat(64), changed: false, teamShares: 7,
      before: afterCounts },
  ],
};

function render(includeTeamShares?: boolean) {
  const html = renderToStaticMarkup(createElement(view.GroupImpactResults, {
    page, siteLabel: "합성 사업장", ...(includeTeamShares === undefined ? {} : { includeTeamShares }),
  }));
  const section = /<section\b[^>]*data-testid="group-review"[^>]*>([\s\S]*?)<\/section>/.exec(html);
  assert.ok(section?.[1]);
  return { html, review: section[1] };
}

test("group review renders ordered device buttons, an inert zero count, and every original row", () => {
  const { html, review } = render(true);
  assert.match(html, /<\/section>\s*<ul\b[^>]*class="rm-group-impact-rows"/);

  const decreases = /<details\b[^>]*data-testid="group-review-inventoryDown"[^>]*>([\s\S]*?)<\/details>/.exec(review);
  assert.ok(decreases?.[1]);
  assert.match(decreases[1], /<summary\b[^>]*>[^<]*2대<\/summary>/);
  assert.deepEqual(
    [...decreases[1].matchAll(/<button\b[^>]*><bdi>\s*([^<]+)<\/bdi><\/button>/g)].map(match => match[1]),
    ["device-z", "device-a"],
  );
  assert.match(review, /<p\b[^>]*data-testid="group-review-watchesDown"[^>]*>[^<]*0대<\/p>/);
  const buttons = [...review.matchAll(/<button\b[^>]*>/g)];
  assert.ok(buttons.length > 0);
  for (const [button] of buttons) assert.match(button, /\stype="button"/);
  assert.doesNotMatch(review, /<(?:a|form|input)\b/);

  assert.deepEqual(
    [...html.matchAll(/<li\b[^>]*data-testid="group-impact-row"[^>]*>\s*<strong>([^<]+) · /g)]
      .map(match => match[1]),
    page.items.map(item => item.id),
  );
  for (const value of [page.scopeRevision, page.siteId, ...page.items.map(item => item.editVersion)]) {
    assert.ok(!html.includes(value), "internal preview metadata must stay out of the markup");
  }
});

test("share review appears only by request and counts affected devices", () => {
  const { html, review } = render(true);
  const shares = /<details\b[^>]*data-testid="group-review-shares"[^>]*>([\s\S]*?)<\/details>/.exec(review);
  assert.ok(shares?.[1]);
  assert.match(shares[1], /<summary\b[^>]*>[^<]*1대<\/summary>/);
  assert.deepEqual([...shares[1].matchAll(/<bdi>([^<]+)<\/bdi>/g)].map(match => match[1]), ["device-z"]);
  assert.match(html, /그룹 변경 시 해제 예정 4건/);

  for (const includeTeamShares of [false, undefined]) {
    const hidden = render(includeTeamShares);
    assert.doesNotMatch(hidden.html, /group-review-shares|group-share-summary|group-share-row|4건|7건/);
  }
});
