import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { SiteReview } from "../../src/components/management/contracts.ts";
import type { SiteReviewState } from "../../src/components/management/useSiteReview.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { SiteReviewContent } = await vite.ssrLoadModule("/src/components/management/SiteReviewPanel.tsx") as
  typeof import("../../src/components/management/SiteReviewPanel.tsx");

const review: SiteReview = {
  siteId: "east",
  cause: "report-delay",
  affected: 1234,
  revision: "a".repeat(64),
  acknowledgedBy: null,
  acknowledgedAt: null,
  owner: null,
  claimedAt: null,
};
const timestamp = "2026-12-27T00:32:00.000Z";
const unexpected = () => { throw new Error("render must not invoke actions"); };
const actions = /data-testid="(?:acknowledge-site|claim-site|reload-site-review)"/g;

function render(state: SiteReviewState) {
  return renderToStaticMarkup(createElement(SiteReviewContent, {
    state, onAcknowledge: unexpected, onClaim: unexpected, onReload: unexpected,
  }));
}

test("사업장 전체 영향 수를 보여 주고 서버 상태에 맞는 동작만 표시한다", () => {
  const initial = render({ kind: "ready", review });
  assert.match(initial, /보고 지연 · 영향 기기 1,234대/);
  assert.match(initial, /확인자<\/dt><dd>미확인<\/dd><dt>담당자<\/dt><dd>미지정/);
  assert.deepEqual(initial.match(actions), ['data-testid="acknowledge-site"']);

  const acknowledged = { ...review, cause: "collection-outage", acknowledgedBy: "admin-1", acknowledgedAt: timestamp } as const;
  const claimable = render({ kind: "ready", review: acknowledged });
  assert.match(claimable, /수집 장애 · 영향 기기 1,234대/);
  assert.match(claimable, /admin-1 · <time/i);
  assert.deepEqual(claimable.match(actions), ['data-testid="claim-site"']);

  for (const owner of ["admin-1", "admin-2"]) {
    const claimed = render({ kind: "ready", review: { ...acknowledged, owner, claimedAt: timestamp } });
    assert.match(claimed, new RegExp(`담당자</dt><dd>${owner} · <time`, "i"));
    assert.equal(claimed.match(/<time /g)?.length, 2);
    assert.equal(claimed.match(actions), null);
  }
});

test("409, 404, 저장 결과 유실 후에는 다시 조회만 제공한다", () => {
  for (const status of [409, 404, 503]) {
    const html = render({ kind: "error", status });
    assert.match(html, /role="alert"/);
    assert.deepEqual(html.match(actions), ['data-testid="reload-site-review"']);
    assert.doesNotMatch(html, /admin-1|영향 기기/);
  }
});

test("진행 중과 접근 오류에서는 추가 동작을 표시하지 않는다", () => {
  for (const kind of ["loading", "saving"] as const) {
    const html = render({ kind });
    assert.match(html, /role="status"/);
    assert.equal(html.match(actions), null);
  }
  for (const status of [401, 403]) assert.equal(render({ kind: "error", status }), "");
});
