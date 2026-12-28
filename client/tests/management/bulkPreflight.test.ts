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

const editVersion = "a".repeat(64);
const asOf = "2026-12-27T00:30:00.123Z";
const receivedAt = "2026-12-27T00:29:00.123Z";
const page: BulkPreflightPage = {
  scopeRevision: "scope-1",
  asOf,
  items: [
    { id: "pc1", generation: 2, os: "windows", status: "insufficient",
      preflight: { arch: "x64", requiredMiB: 256, space: "insufficient", receivedAt,
        install: "system", service: "stopped", tray: "unknown", session: "signed-out" } },
    { id: "pc2", generation: 1, os: "macos", status: "enough",
      preflight: { arch: "arm64", requiredMiB: 256, space: "enough", receivedAt,
        screen: "denied", input: "granted" } },
    { id: "pc3", generation: 1, os: "linux", status: "unknown",
      preflight: { arch: "x64", requiredMiB: 256, space: "unknown", receivedAt,
        session: "wayland", capture: "approval-required", input: "unknown" } },
    { id: "pc4", generation: 1, os: "unknown", status: "never", preflight: null },
    { id: "pc5", generation: 1, os: "windows", status: "suspended", preflight: null },
    { id: "pc6", generation: 1, os: "linux", status: "outage", preflight: null },
    { id: "pc7", generation: 1, os: "linux", status: "stale", preflight: null },
    { id: "pc8", generation: 1, os: "linux", status: "missing", preflight: null },
  ],
};

test("requires 1–120 unique targets with valid edit versions and preserves selection order", () => {
  const rows = Array.from({ length: 121 }, (_, index) => ({ id: `pc-${index}`, editVersion }));
  assert.deepEqual(view.bulkPreflightTargets(rows.slice(0, 120)), rows.slice(0, 120));
  assert.deepEqual(view.bulkPreflightTargets([rows[1], rows[0]]), [rows[1], rows[0]]);
  for (const invalid of [
    [], rows, [rows[0], rows[0]], [{ id: "pc" }], [{ id: "pc", editVersion: "b" }],
    [{ id: "pc bad", editVersion }],
  ]) assert.equal(view.bulkPreflightTargets(invalid), null);
});

test("rejects an entire response with incorrect scope, count, identity or order", () => {
  const targets = page.items.map(({ id }) => ({ id, editVersion }));
  assert.equal(view.matchesBulkPreflight(page, page.scopeRevision, targets), true);
  for (const invalid of [
    { ...page, scopeRevision: "scope-2" },
    { ...page, items: page.items.slice(1) },
    { ...page, items: [{ ...page.items[0], id: "replacement" }, ...page.items.slice(1)] },
    { ...page, items: [...page.items].reverse() },
  ]) assert.equal(view.matchesBulkPreflight(invalid, page.scopeRevision, targets), false);
});

test("renders counts, filters, server timestamps and OS or status-specific guidance", () => {
  const html = renderToStaticMarkup(createElement(view.BulkPreflightResults, { page }));
  assert.match(html, /data-testid="bulk-preflight-summary"[^>]*><p>전체 8대 · 보고 정지 1대 · 수집 장애 1대/);
  assert.ok(html.includes(`<time dateTime="${asOf}">${asOf}</time>`));
  assert.match(html, /data-testid="bulk-preflight-filter"><option value="all" selected="">전체/);
  for (const { status } of page.items) assert.ok(html.includes(`<option value="${status}">`));
  const rows = html.split('data-testid="bulk-preflight-row">').slice(1);
  assert.equal(rows.length, page.items.length);
  for (const [index, row] of rows.entries()) {
    const item = page.items[index];
    assert.ok(row.includes(`<dt>기기 ID</dt><dd>${item.id}</dd><dt>등록 세대</dt><dd>${item.generation}</dd>`));
    assert.match(row, /<summary data-testid="bulk-preflight-details">/);
    assert.equal(row.includes(`dateTime="${receivedAt}"`), item.preflight !== null);
  }
  assert.ok(rows[0].includes("설치 위치의 여유 공간을 확보한 뒤 다시 확인하세요."));
  assert.ok(rows[0].includes("Windows 서비스 관리에서 Rete 서비스 상태와 오류를 확인하세요."));
  assert.match(rows[1], /개인정보 보호 및 보안/);
  assert.match(rows[2], /Wayland 데스크톱/);
  for (const [index, text] of ["첫 보고 여부", "정지 사유", "장애가 해결된 뒤", "시스템 시각", "현재 등록 세대"].entries()) {
    assert.ok(rows[index + 3].includes(text));
  }
  assert.match(html, /배포 적합성과 실제 접속 가능 여부는 별도로 확인하세요/);
});
