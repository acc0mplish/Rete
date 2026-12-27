import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { BulkPreflightPage } from "../../src/components/management/contracts.ts";
import type * as Versions from "../../src/components/management/PreflightVersions.tsx";
import type * as View from "../../src/components/management/BulkPreflight.tsx";

let vite: ViteDevServer | undefined;
let view: typeof View;
let versions: typeof Versions;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/BulkPreflight.tsx") as typeof View;
  versions = await vite.ssrLoadModule("/src/components/management/PreflightVersions.tsx") as typeof Versions;
});

after(async () => {
  await vite?.close();
});

const asOf = "2026-12-27T00:30:00.123Z";
const receivedAt = "2026-12-27T00:20:00.123Z";
const checkedAt = "2026-12-26T15:10:05.456Z";
const items: BulkPreflightPage["items"] = [
  { id: "mac", generation: 1, os: "macos", status: "stale",
    preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt: checkedAt,
      screen: "denied", input: "granted" },
    versionEvidence: { source: "desktop", version: "1.0.0", target: "2.0.0", state: "below", receivedAt } },
  { id: "new", generation: 1, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null } },
];
const page: BulkPreflightPage = { scopeRevision: "scope-1", asOf, items };
const plainPage = {
  ...page,
  items: items.map(({ versionEvidence: _evidence, ...item }) => item),
};

test("renders an unchecked opt-in alongside the existing request action", () => {
  const html = renderToStaticMarkup(createElement(view.BulkPreflight, {
    rows: [{
      id: "mac", editVersion: "a".repeat(64), name: "Mac", alias: null,
      site: { id: "site", label: "Site" }, group: null, owner: null, os: "macos",
      version: "1.0.0", lastReportAt: receivedAt, reportState: "delayed",
    }],
    inventory: {},
    scopeRevision: page.scopeRevision,
    onAccessError() {},
    onStale() {},
  }));
  assert.match(html, /data-testid="bulk-preflight-run"/);
  const toggle = html.match(/<input\b[^>]*data-testid="bulk-preflight-versions"[^>]*>/)?.[0];
  assert.ok(toggle);
  assert.match(toggle, /type="checkbox"/);
  assert.doesNotMatch(toggle, /\bchecked\b/);
});

test("requires evidence for every requested row and rejects unrequested evidence", () => {
  const targets = items.map(({ id }) => ({ id, editVersion: "a".repeat(64) }));
  assert.equal(view.matchesBulkPreflight(page, page.scopeRevision, targets, true), true);
  assert.equal(view.matchesBulkPreflight(page, page.scopeRevision, targets), false);
  assert.equal(view.matchesBulkPreflight(plainPage, page.scopeRevision, targets), true);
  assert.equal(view.matchesBulkPreflight(plainPage, page.scopeRevision, targets, true), false);
  const mixed = { ...page, items: [items[0], plainPage.items[1]] };
  assert.equal(view.matchesBulkPreflight(mixed, page.scopeRevision, targets, true), false);
  assert.equal(view.matchesBulkPreflight(mixed, page.scopeRevision, targets), false);
});

test("renders localized evidence, whole-result counts, and both filter defaults in SSR", () => {
  const html = renderToStaticMarkup(createElement(view.BulkPreflightResults, { page }));
  assert.match(html, /버전 상태 \(전체 2대\) · 목표 미달 1대 · 목표 충족 0대 · 보고 없음 1대/);
  assert.match(html, /근거 출처 \(전체 2대\) · 데스크톱 파일 근거 있음 1대/);
  for (const [filter, options] of [
    ["state", ["all", "below", "met", "unknown", "unconfigured"]],
    ["source", ["all", "desktop", "other", "unreported"]],
  ] as const) {
    const select = html.match(new RegExp(`data-testid="preflight-version-${filter}">(.+?)</select>`))?.[1];
    assert.ok(select);
    assert.match(select, /^<option value="all" selected="">전체/);
    assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map(([, value]) => value), options);
  }
  assert.ok(html.includes(`dateTime="${asOf}" class="rm-preflight-time">2026. 12. 27. 9:30:00 KST</time>`));
  assert.match(html, /점검 조회 시점에 서버가 마지막으로 수락한 보고를 기준으로 합니다\. 선택 당시와 값이 달라질 수 있습니다\./);
  assert.match(html, /설치·업데이트 성공이나 접속 허가 여부/);
  const reports = html.split('data-testid="preflight-version-row"').slice(1);
  assert.equal(reports.length, 2);
  assert.match(reports[0], /<dt>보고 버전<\/dt><dd>1\.0\.0<\/dd><dt>목표 버전<\/dt><dd>2\.0\.0/);
  assert.ok(reports[0].includes(`dateTime="${receivedAt}" class="rm-preflight-time">2026. 12. 27. 9:20:00 KST</time>`));
  assert.ok(reports[0].includes(`dateTime="${checkedAt}" class="rm-preflight-time">2026. 12. 27. 0:10:05 KST</time>`));
  assert.match(reports[0], /마지막으로 수락된 보고 값/);
  assert.match(reports[1], /수신 기록 없음/);

  const plain = renderToStaticMarkup(createElement(view.BulkPreflightResults, { page: plainPage }));
  assert.doesNotMatch(plain, /data-testid="preflight-version-|KST/);
  for (const value of [asOf, checkedAt]) {
    assert.ok(plain.includes(`<time dateTime="${value}">${value}</time>`));
  }
});

test("explains unconfigured targets without promising a separate selection panel in SSR", () => {
  const html = renderToStaticMarkup(createElement(view.BulkPreflightResults, {
    page: { ...page, items: [{ ...items[0], versionEvidence: {
      source: "desktop", version: "1.0.0", target: null, state: "unconfigured", receivedAt,
    } }] },
  }));
  assert.match(html, /<dt>목표 버전<\/dt><dd>미지정<\/dd>/);
  assert.match(html, /목표가 설정된 경우에만 버전을 비교합니다\./);
  assert.doesNotMatch(html, /선택 당시 버전 현황|별도로 표시됩니다/);
});

test("guards invalid opted-in timestamps in SSR", () => {
  const html = renderToStaticMarkup(createElement(view.BulkPreflightResults, {
    page: { ...page, asOf: "invalid" },
  }));
  assert.match(html, /기준 시각 확인 불가/);
  assert.doesNotMatch(html, /Invalid Date|dateTime="invalid"/);
});

test("combines version state and source and allows legacy rows with all selected", () => {
  assert.deepEqual(items.filter(item => versions.matchesPreflightVersion(item, "below", "desktop")), [items[0]]);
  assert.deepEqual(items.filter(item => versions.matchesPreflightVersion(item, "below", "unreported")), []);
  assert.deepEqual(items.filter(item => versions.matchesPreflightVersion(item, "all", "unreported")), [items[1]]);
  assert.ok(plainPage.items.every(item => versions.matchesPreflightVersion(item, "all", "all")));
});
