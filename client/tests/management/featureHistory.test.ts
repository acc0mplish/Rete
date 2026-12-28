import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, FeatureHistoryEntry, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as DeviceDetailComponent } from "../../src/components/management/DeviceDetail.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof DeviceDetailComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx"));
});

after(async () => {
  await vite?.close();
});

const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "installation-124",
  name: "업무용 기기",
  alias: null,
  site: { id: "site-1", label: "서울 사업장" },
  group: null,
  owner: null,
  os: "windows",
  version: "1.0.0",
  lastReportAt: null,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
};

function report(sequence: number, receivedAt = new Date(Date.UTC(2026, 11, 27, 0, sequence)).toISOString()): RecentReport {
  return { sequence, receivedAt, os: "windows", version: "1.0.0" };
}

function render(recentReports: readonly RecentReport[], featureHistory?: readonly FeatureHistoryEntry[], refreshing = false) {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: device.id,
    detail: { kind: "ready", data: { ...device, recentReports, featureHistory }, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

function feature(html: string, id: keyof FeatureHistoryEntry["modules"]) {
  const section = html.match(/data-testid="feature-history" aria-labelledby="([^"]+)">(.*?)<\/section>/s);
  assert.ok(section);
  assert.ok(section[2].includes(`<h3 id="${section[1]}">`));
  const row = section[2].split(`data-feature="${id}">`)[1]?.split("</li>")[0];
  assert.ok(row);
  return row;
}

test("renders history only when supplied, separate from the recent reports and OS/version comparison", () => {
  assert.doesNotMatch(render([report(1)]), /data-testid="feature-history"/);
  const html = render([report(1)], [{ sequence: 1, modules: { terminal: "available" } }]);
  assert.match(html, /data-testid="recent-reports".*data-testid="report-transitions".*<\/section><\/section><section[^>]+data-testid="feature-history"/s);
  assert.match(feature(html, "terminal"), /최신 보고 상태<\/dt><dd>사용 가능으로 보고됨.*비교 가능한 보고 쌍 없음/s);
});

test("shows the latest adjacent change with receipt evidence despite sequence gaps", () => {
  const latest = report(9);
  const html = render([latest, report(7), report(4)], [
    { sequence: 9, modules: { terminal: "available", "core.host": "not-applicable" } },
    { sequence: 7, modules: { terminal: "policy-blocked", "core.host": "not-applicable" } },
    { sequence: 4, modules: { terminal: "permission-required", "core.host": "not-applicable" } },
  ]);
  const terminal = feature(html, "terminal");
  assert.match(terminal, /정책 차단 → 사용 가능으로 보고됨/);
  assert.match(terminal, /이전 보고 순번 7 · 이후 보고 순번 9 · 서버 수신 <time datetime="2026-12-27T00:09:00\.000Z"/i);
  assert.doesNotMatch(terminal, /현장 권한 필요/);
  const host = feature(html, "core.host");
  assert.match(host, /비교 가능한 보고에서 상태 변경 없음/);
  for (const row of [terminal, host]) {
    assert.match(row, /<dt>순번 공백<\/dt><dd data-testid="feature-history-gaps">비교한 2쌍에서 중간 보고를 확인할 수 없습니다\.<\/dd>/);
  }
});

test("distinguishes partial omissions, an entirely omitted report, and no immediate evidence", () => {
  const reports = [report(6), report(4), report(2)];
  const entries = [
    { sequence: 4, modules: { terminal: "policy-blocked" } },
    { sequence: 2, modules: { terminal: "available", "clipboard.text-image": "available" } },
  ] satisfies readonly FeatureHistoryEntry[];
  const partial = render(reports, [{ sequence: 6, modules: { "core.host": "available" } }, ...entries]);
  const omitted = render(reports, entries);
  for (const html of [partial, omitted]) {
    assert.match(feature(html, "terminal"), /미확인 · 최신 보고에서 누락.*직전 보고 순번 4 · 정책 차단.*사용 가능으로 보고됨 → 정책 차단.*일부 보고만 비교 가능 \(1\/2쌍\)/s);
    assert.match(feature(html, "terminal"), /data-testid="feature-history-gaps">비교한 1쌍에서 중간 보고를 확인할 수 없습니다\./);
    assert.match(feature(html, "clipboard.text-image"), /<dd>미확인<\/dd>.*비교 가능한 보고 쌍 없음/s);
    assert.doesNotMatch(feature(html, "clipboard.text-image"), /feature-history-gaps/);
  }
  assert.match(feature(omitted, "core.host"), /<dd>미확인<\/dd>.*비교 가능한 보고 쌍 없음/s);
});

test("does not bridge missing evidence or compare invalid and reversed receipt times", () => {
  const entries = [
    { sequence: 5, modules: { terminal: "available" } },
    { sequence: 1, modules: { terminal: "policy-blocked" } },
  ] satisfies readonly FeatureHistoryEntry[];
  for (const reports of [
    [report(5), report(3), report(1)],
    [report(5, "invalid"), report(1)],
    [report(5, report(0).receivedAt), report(1)],
  ]) {
    const terminal = feature(render(reports, entries), "terminal");
    assert.match(terminal, /비교 가능한 보고 쌍 없음/);
    assert.doesNotMatch(terminal, /→|상태 변경 없음|feature-history-gaps/);
  }
});

test("shows consecutive report changes without gaps and hides history while refreshing", () => {
  const reports = [report(2), report(1)];
  const entries = [
    { sequence: 2, modules: { terminal: "available" } },
    { sequence: 1, modules: { terminal: "policy-blocked" } },
  ] satisfies readonly FeatureHistoryEntry[];
  const html = render(reports, entries);
  assert.match(feature(html, "terminal"), /정책 차단 → 사용 가능으로 보고됨.*이전 보고 순번 1 · 이후 보고 순번 2/s);
  assert.doesNotMatch(html, /feature-history-gaps/);
  const refreshing = render(reports, entries, true);
  assert.match(refreshing, /기기 상세를 새로고침하는 중입니다\./);
  assert.doesNotMatch(refreshing, /data-testid="feature-history"/);
});
