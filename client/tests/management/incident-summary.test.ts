import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { SiteDiagnostic } from "../../src/components/management/contracts.ts";
import { summarizeIncidentGroups, type IncidentFilter } from "../../management/incidentSummary.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { IncidentSummary } = await vite.ssrLoadModule("/src/components/management/IncidentSummary.tsx") as
  typeof import("../../src/components/management/IncidentSummary.tsx");

const outageConfirmed: SiteDiagnostic = {
  site: { id: "secret-east-id", label: "동부 합성 사업장" },
  cause: "collection-outage",
  registered: 20, affected: 20,
  delayed: null, longUnreported: null, neverReported: null,
  lastConfirmedAt: "2026-12-27T00:26:00.000Z",
};
const outageUnknown: SiteDiagnostic = {
  site: { id: "secret-west-id", label: "서부 합성 사업장" },
  cause: "collection-outage",
  registered: 5, affected: 5,
  delayed: null, longUnreported: null, neverReported: null,
  lastConfirmedAt: null,
};
const delay: SiteDiagnostic = {
  site: { id: "secret-south-id", label: "남부 합성 사업장" },
  cause: "report-delay",
  registered: 10, affected: 6,
  delayed: 3, longUnreported: 2, neverReported: 1,
  lastConfirmedAt: null,
};

function render(entries: readonly SiteDiagnostic[], filter: IncidentFilter = "all", excludesSuspended = true) {
  return renderToStaticMarkup(createElement(IncidentSummary, { entries, filter, excludesSuspended }));
}

test("실제 SiteDiagnostic 입력을 원인별 사업장·기기 합계와 누락 수로 묶는다", () => {
  const summary = summarizeIncidentGroups([outageConfirmed, outageUnknown, delay], "report-delay");
  const outage = summary.groups["collection-outage"];
  const delayed = summary.groups["report-delay"];
  assert.equal(outage.sites, 2);
  assert.equal(outage.devices, 25);
  assert.equal(outage.confirmedSites, 1);
  assert.equal(outage.unconfirmedSites, 1);
  assert.equal(outage.confirmedAt, outageConfirmed.lastConfirmedAt);
  assert.equal(delayed.sites, 1);
  assert.equal(delayed.devices, 6);
  assert.equal(delayed.delayed, 3);
  assert.equal(delayed.longUnreported, 2);
  assert.equal(delayed.neverReported, 1);
  assert.equal(summary.totalSites, 3);
  assert.equal(summary.totalDevices, 31);
  assert.equal(summary.filter, "report-delay");
  assert.equal(summary.filteredSites, 1);
  assert.equal(summary.filteredDevices, 6);
  assert.doesNotMatch(JSON.stringify(summary), /secret-|합성 사업장/);
});

const missingBreakdown = {
  ...delay,
  site: { id: "secret-null-id", label: "누락 합성 사업장" },
  delayed: null, longUnreported: null, neverReported: null,
} as unknown as SiteDiagnostic;

const missingAffected = {
  ...outageUnknown,
  site: { id: "secret-count-id", label: "합계 누락 사업장" },
  affected: null,
} as unknown as SiteDiagnostic;

test("누락된 시각과 분류값을 0이나 정상으로 추론하지 않는다", () => {
  const summary = summarizeIncidentGroups([missingBreakdown, missingAffected]);
  assert.equal(summary.groups["report-delay"].delayed, null);
  assert.equal(summary.groups["report-delay"].missingDetails, 1);
  assert.equal(summary.groups["collection-outage"].missingAffected, 1);
  assert.equal(summary.groups["collection-outage"].unconfirmedSites, 1);
  assert.equal(summary.groups["collection-outage"].confirmedAt, null);
});

test("읽기 전용 한국어 그룹과 출처·확인 근거·다음 조치를 표시하고 사업장 ID를 노출하지 않는다", () => {
  const html = render([outageConfirmed, outageUnknown, delay]);
  assert.match(html, /data-testid="incident-summary"/);
  assert.match(html, /수집 장애 · 영향 사업장 2곳 · 영향 기기 25대/);
  assert.match(html, /보고 지연 · 영향 사업장 1곳 · 영향 기기 6대/);
  assert.match(html, /보고 지연 3대 · 장기 미보고\s*2대 · 최초 미보고\s*1대/);
  assert.match(html, /자료 출처: 현재 조회 결과의 사업장 진단\(siteDiagnostics\)/);
  assert.match(html, /보고 상태 필터 제외[^<]*관리 보고 정지 기기 제외/);
  assert.match(html, /최근 확인 시각 <time dateTime="2026-12-27T00:26:00.000Z"/i);
  assert.match(html, /마지막 확인 시각 기록 없음 1곳/);
  assert.match(html, /정상 여부는 판단하지 않습니다/);
  assert.match(html, /확인 근거: 운영 담당자가 선언한 수집 장애 상태/);
  assert.match(html, /다음 조치: 운영 담당자에게/);
  assert.match(html, /다음 조치: 개별 클라이언트의 마지막 보고 시각/);
  assert.match(html, /연속 두 번의 정상 보고/);
  assert.doesNotMatch(html, /secret-|동부 합성 사업장|서부 합성 사업장|남부 합성 사업장/);
  assert.doesNotMatch(html, /<button|acknowledge-site|claim-site|data-site-id/);
});

test("빈 그룹과 누락 입력에서는 정상 여부를 단정하지 않고 누락 합계를 알린다", () => {
  const empty = render([]);
  assert.match(empty, /수집 장애 · 영향 사업장 0곳 · 영향 기기 0대/);
  assert.match(empty, /수집 장애로 분류된 사업장 없음 · 정상 여부를 단정하지 않습니다/);
  assert.match(empty, /보고 지연으로 분류된 사업장 없음/);
  assert.match(empty, /정상 여부는 개별 기기 보고 기록으로 확인하세요/);

  const missing = render([missingBreakdown, missingAffected]);
  assert.match(missing, /영향 기기 수 누락 1곳 · 합계는 확인된 값만 포함합니다/);
  assert.match(missing, /세부 수치 누락 1곳/);
  assert.match(missing, /누락값을 0으로 간주하지 않습니다/);
  assert.doesNotMatch(missing, /보고 지연 0대 · 장기 미보고\s*0대/);
});

test("기존 원인 필터와 제외 안내를 그대로 따르고 좁은 화면용 KLIC 토큰 CSS를 사용한다", () => {
  const html = render([outageConfirmed, delay], "report-delay", false);
  assert.match(html, /현재 원인 필터: 보고 지연/);
  assert.match(html, /현재 필터 표시 대상: 보고 지연 1곳 ·\s*6대/);
  assert.doesNotMatch(html, /관리 보고 정지 기기 제외/);

  const css = readFileSync(new URL("../../src/components/management/incidentSummary.css", import.meta.url), "utf8");
  assert.match(css, /var\(--klic-component-field-spacing-internal\)/);
  assert.match(css, /var\(--klic-component-block-color-border\)/);
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(css, /min-inline-size: 0/);
  assert.match(css, /overflow-wrap: anywhere/);
  assert.match(css, /@media \(max-inline-size: 20rem\)/);
  assert.doesNotMatch(css, /\b\d+px\b/);
});
