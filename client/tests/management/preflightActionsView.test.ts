import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { BulkPreflightPage } from "../../src/components/management/contracts.ts";
import type { BulkPreflightResults as Results } from "../../src/components/management/BulkPreflight.tsx";
import type { PreflightActions as Actions } from "../../src/components/management/PreflightActions.tsx";

let vite: ViteDevServer | undefined;
let BulkPreflightResults: typeof Results;
let PreflightActions: typeof Actions;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ BulkPreflightResults } = await vite.ssrLoadModule("/src/components/management/BulkPreflight.tsx"));
  ({ PreflightActions } = await vite.ssrLoadModule("/src/components/management/PreflightActions.tsx"));
});

after(async () => {
  await vite?.close();
});

const receivedAt = "2026-12-29T00:00:00.000Z";
const common = { arch: "x64", requiredMiB: 256, space: "enough", receivedAt } as const;
const healthy = { ...common, install: "system", service: "running", tray: "running", session: "active" } as const;
const page: BulkPreflightPage = {
  scopeRevision: "scope-1",
  asOf: receivedAt,
  items: [
    { id: "stale", generation: 1, os: "windows", status: "stale", preflight: null },
    { id: "low-space", generation: 1, os: "windows", status: "insufficient",
      preflight: { ...healthy, space: "insufficient", service: "stopped", tray: "unknown" } },
    { id: "wayland", generation: 1, os: "linux", status: "enough",
      preflight: { ...common, session: "wayland", capture: "approval-required", input: "unknown" } },
    { id: "unknown-tray", generation: 1, os: "windows", status: "enough",
      preflight: { ...healthy, tray: "unknown" } },
    { id: "healthy", generation: 1, os: "windows", status: "enough", preflight: healthy },
  ],
};

function actionOptions(html: string) {
  const select = html.match(/<select\b[^>]*data-testid="bulk-preflight-action"[^>]*>(.*?)<\/select>/s)?.[1];
  assert.ok(select);
  return [...select.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)];
}

test("renders the selected action, all counts including zero, and guidance", () => {
  const html = renderToStaticMarkup(createElement(PreflightActions, {
    items: page.items.slice(0, 3), value: "platform", onChange: () => {},
  }));
  const options = actionOptions(html);
  const distribution = [
    ["all", "전체", 3],
    ["evidence", "점검 근거 확인", 1],
    ["space", "설치 공간 확보", 1],
    ["platform", "운영체제 조치", 1],
    ["unknown", "진단 정보 확인", 0],
    ["none", "해당 사유 없음", 0],
  ] as const;
  assert.deepEqual(options.map(([, value, , label]) => [value, label]),
    distribution.map(([value, label, count]) => [value, `${label} (${count}대)`]));
  assert.deepEqual(options.filter(([, , attrs]) => attrs.includes('selected=""')).map(([, value]) => value), ["platform"]);
  const summary = html.match(/<([\w-]+)\b[^>]*data-testid="bulk-preflight-action-summary"[^>]*>(.*?)<\/\1>/s)?.[2];
  assert.ok(summary);
  const summaryText = summary.replace(/<[^>]+>/g, " ");
  for (const [, label, count] of distribution) {
    assert.match(summaryText, new RegExp(`${label}\\s+${count}대`));
  }
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /우선순위[^.]*점검 근거[^.]*설치 공간[^.]*운영체제[^.]*진단 정보/);
  assert.match(text, /다른 사유[^.]*상세/);
  assert.match(text, /설치 성공[^.]*판단[^.]*(?:없|않)/);
});

test("renders all row actions by default and retains overlapping reasons", () => {
  const html = renderToStaticMarkup(createElement(BulkPreflightResults, { page }));
  assert.deepEqual(actionOptions(html).filter(([, , attrs]) => attrs.includes('selected=""')).map(([, value]) => value), ["all"]);
  const rows = html.split('data-testid="bulk-preflight-row"').slice(1);
  assert.deepEqual(rows.map(row => [
    row.match(/<dt>기기 ID<\/dt><dd>([^<]+)<\/dd>/)?.[1],
    row.match(/data-testid="bulk-preflight-row-action"[^>]*>([^<]+)</)?.[1],
  ]), [
    ["stale", "점검 근거 확인"],
    ["low-space", "설치 공간 확보"],
    ["wayland", "운영체제 조치"],
    ["unknown-tray", "진단 정보 확인"],
    ["healthy", "해당 사유 없음"],
  ]);
  assert.match(rows[1], /data-testid="bulk-preflight-reasons"[^>]*>설치 공간 부족 · 윈도우 서비스·트레이·세션 문제 · 진단 미확인<\/dd>/);
  assert.match(rows[2], /data-testid="bulk-preflight-reasons"[^>]*>리눅스 세션·캡처·입력 조치 · 진단 미확인<\/dd>/);
});
