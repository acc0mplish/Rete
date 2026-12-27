import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { SiteDiagnostic } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { SiteDiagnostics } = await vite.ssrLoadModule("/src/components/management/SiteDiagnostics.tsx") as
  typeof import("../../src/components/management/SiteDiagnostics.tsx");

const delay: SiteDiagnostic = {
  site: { id: "east", label: "<본점>" },
  cause: "report-delay",
  registered: 10,
  affected: 3,
  delayed: 1,
  longUnreported: 1,
  neverReported: 1,
  lastConfirmedAt: null,
};
const outage: SiteDiagnostic = {
  site: { id: "west", label: "<본점>" },
  cause: "collection-outage",
  registered: 1300,
  affected: 1250,
  delayed: null,
  longUnreported: null,
  neverReported: null,
  lastConfirmedAt: null,
};

function render(entries: readonly SiteDiagnostic[]) {
  return renderToStaticMarkup(createElement(SiteDiagnostics, { entries, excludesSuspended: true }));
}

test("원인별 합계는 처음 표시되는 다섯 곳 밖의 사업장도 포함한다", () => {
  const extra = Array.from({ length: 4 }, (_, index) => ({
    ...delay, site: { id: `extra-${index}`, label: `지점 ${index}` },
  }));
  const html = render([delay, ...extra, outage]);
  assert.match(html, /영향 사업장 6곳 · 영향 기기 1,265대/);
  assert.match(html, /수집 장애 · 영향 사업장 1곳 · 영향 기기 1,250대/);
  assert.match(html, /보고 지연 · 영향 사업장 5곳 · 영향 기기 15대/);
  assert.deepEqual(Array.from(html.matchAll(/data-site-id="([^"]+)"/g), match => match[1]), [
    "east", "extra-0", "extra-1", "extra-2", "extra-3",
  ]);
  assert.match(html, /&lt;본점&gt; \(east\)/);
  assert.match(html, /data-testid="more-diagnostics"/);
  assert.match(html, /관리 보고 정지 기기 제외/);
});

test("원인 필터는 서버 원인 값을 사용하고 전체를 기본으로 표시한다", () => {
  const html = render([outage]);
  assert.match(html, /<label[^>]*>진단 원인<select data-testid="diagnostic-filter">/);
  assert.match(html, /<option value="all" selected="">전체<\/option>/);
  assert.match(html, /<option value="collection-outage">수집 장애<\/option>/);
  assert.match(html, /<option value="report-delay">보고 지연<\/option>/);
  assert.match(html, /보고 지연 · 영향 사업장 0곳 · 영향 기기 0대/);
  assert.doesNotMatch(html, /해당하는 사업장이 없습니다|more-diagnostics|acknowledge-site|claim-site/);
});
