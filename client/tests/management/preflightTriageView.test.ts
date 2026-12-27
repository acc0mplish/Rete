import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { BulkPreflightPage } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/BulkPreflight.tsx";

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
  view = await vite.ssrLoadModule("/src/components/management/BulkPreflight.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

const asOf = "2026-12-27T00:30:00.123Z";
const receivedAt = "2026-12-27T00:29:00.123Z";
const unsafeId = '<img src=x onerror="alert(1)">&';
const page: BulkPreflightPage = {
  scopeRevision: "scope-1",
  asOf,
  items: [
    { id: unsafeId, generation: 2, os: "windows", status: "insufficient",
      preflight: { arch: "x64", requiredMiB: 256, space: "insufficient", receivedAt,
        install: "system", service: "stopped", tray: "unknown", session: "signed-out" } },
    { id: "pc-mac", generation: 1, os: "macos", status: "enough",
      preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt,
        screen: "denied", input: "granted" } },
    { id: "pc-linux", generation: 1, os: "linux", status: "enough",
      preflight: { arch: "x64", requiredMiB: 256, space: "enough", receivedAt,
        session: "wayland", capture: "approval-required", input: "unknown" } },
    { id: "pc-offline", generation: 1, os: "linux", status: "stale", preflight: null },
    { id: "pc-ready", generation: 1, os: "windows", status: "enough",
      preflight: { arch: "x64", requiredMiB: 256, space: "enough", receivedAt,
        install: "user", service: "not-applicable", tray: "running", session: "active" } },
    { id: "pc-new", generation: 1, os: "unknown", status: "never", preflight: null },
  ],
};

function renderResults() {
  return renderToStaticMarkup(createElement(view.BulkPreflightResults, { page }));
}

function readReasonOptions(html: string) {
  const reasonOptions = html.match(/<select\b[^>]*data-testid="bulk-preflight-reason"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(reasonOptions);
  return [...reasonOptions.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)];
}

test("renders localized reason options, overlapping whole-result counts and the initial filter controls", () => {
  const html = renderResults();
  assert.match(html, /data-testid="bulk-preflight-summary"[^>]*><p>전체 6대 · 보고 정지 0대 · 수집 장애 0대/);
  assert.match(html, /data-testid="bulk-preflight-filter"><option value="all" selected="">전체/);
  const options = readReasonOptions(html);
  assert.deepEqual(options.map(([, value]) => value), ["all", "evidence", "space", "windows", "macos", "linux", "unknown"]);
  assert.match(options[0][2], /\bselected=""/);
  assert.equal(options.filter(([, , attrs]) => attrs.includes('selected=""')).length, 1);

  const beforeRows = html.split('data-testid="bulk-preflight-row"')[0];
  const counts = new Map([["evidence", 2], ["space", 1], ["windows", 1], ["macos", 1], ["linux", 1], ["unknown", 2]]);
  assert.match(beforeRows, /전체 결과 기준/);
  for (const [, value, , label] of options.slice(1)) {
    const count = counts.get(value);
    assert.match(label, /[가-힣]/, value);
    assert.ok(beforeRows.replace(/<[^>]*>/g, "").includes(`${label} ${count}대`), value);
  }

  assert.match(html, /<input\b[^>]*data-testid="bulk-preflight-query"[^>]*value=""/);
  assert.match(html, /<button\b[^>]*data-testid="bulk-preflight-reset"[^>]*>[가-힣\s]+<\/button>/);
  assert.match(html, /필터 결과 6대/);
});

test("renders row reasons and preserves read-only guidance, detail markup and escaped IDs", () => {
  const html = renderResults();
  assert.match(html, /배포 적합성과 실제 접속 가능 여부는 별도로 확인하세요/);
  assert.ok(html.includes(`<time dateTime="${asOf}">${asOf}</time>`));
  const rows = html.split('data-testid="bulk-preflight-row">').slice(1);
  const expected = [
    ["space", "windows", "unknown"], ["macos"], ["linux", "unknown"], ["evidence"], [], ["evidence"],
  ];
  const labels = new Map(readReasonOptions(html).slice(1).map(([, value, , label]) => [value, label]));
  assert.equal(rows.length, page.items.length);
  for (const [index, row] of rows.entries()) {
    const item = page.items[index];
    const id = index === 0 ? "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;" : item.id;
    assert.ok(row.includes(`<dt>기기 ID</dt><dd>${id}</dd><dt>등록 세대</dt><dd>${item.generation}</dd>`));
    assert.match(row, /<details><summary data-testid="bulk-preflight-details">점검 상세<\/summary>/);
    assert.equal(row.includes(`dateTime="${receivedAt}"`), item.preflight !== null);
    const reasons = row.match(/<dd\b[^>]*data-testid="bulk-preflight-reasons"[^>]*>([^<]*)<\/dd>/)?.[1];
    assert.ok(reasons);
    for (const [value, label] of labels) {
      assert.equal(reasons.includes(label), expected[index].includes(value), `${item.id}: ${value}`);
    }
  }
  assert.doesNotMatch(html, /<img\b/);
  assert.match(rows[0], /Windows 서비스 관리/);
  assert.match(rows[1], /개인정보 보호 및 보안/);
  assert.match(rows[2], /Wayland 데스크톱/);
  assert.match(rows[3], /시스템 시각/);
  assert.match(rows[5], /첫 보고 여부/);
});
