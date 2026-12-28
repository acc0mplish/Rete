import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { AssetLookup, ManagementSession, OnboardingItem } from "../../src/components/management/contracts.ts";

let vite: ViteDevServer | undefined;
let resultView: typeof import("../../src/components/management/RegistryRecheckResult.tsx");
let controlView: typeof import("../../src/components/management/RegistryRecheck.tsx");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  resultView = await vite.ssrLoadModule("/src/components/management/RegistryRecheckResult.tsx") as typeof resultView;
  controlView = await vite.ssrLoadModule("/src/components/management/RegistryRecheck.tsx") as typeof controlView;
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-27T00:00:00Z";
const row: OnboardingItem = {
  id: "fixture-device", siteId: "fixture-site", name: "목록 기기",
  stage: "awaiting", generation: 2, collectionOutage: false,
};
const otherSite = "fixture-other-site";
const session: ManagementSession = {
  organization: { id: "fixture-org", label: "테스트 조직" },
  principal: { id: "fixture-admin", label: "테스트 관리자", role: "admin" },
  permissions: { organization: true, clients: false },
  scopeRevision: "fixture-revision",
  syncedAt: asOf,
  scope: { sites: [{ id: row.siteId, label: "사업장 A" }, { id: otherSite, label: "사업장 B" }], groups: [], os: [] },
};
const active = {
  kind: "active", siteId: row.siteId, name: "조회 기기", generation: 2, lastReportAt: null,
  suspended: false, collectionOutage: false, event: "registered", recordedAt: asOf,
} as const;
const lookup: AssetLookup = { id: row.id, asOf, scopeRevision: session.scopeRevision, record: active };

function renderResult(data: AssetLookup) {
  return renderToStaticMarkup(createElement(resultView.RegistryRecheckResult, { row, data }));
}

test("registry comparison shows state and uses the list generation as its expectation", () => {
  const same = renderResult(lookup);
  const changed = renderResult({ ...lookup, record: { ...active, generation: 3 } });
  const unknown = renderResult({ ...lookup, record: null });
  for (const html of [same, changed, unknown]) {
    assert.match(html, /data-testid="registry-comparison"/);
    assert.match(html, /기대 세대 대조 \(2\)/);
  }
  assert.match(same, /단계·세대 일치/);
  assert.match(same, />일치</);
  assert.match(changed, /등록 상태 변경/);
  assert.match(changed, />불일치</);
  assert.match(changed, /목록[^<]*다시[^<]*적용/);
  assert.match(unknown, /대조 불가/);
  assert.match(unknown, /비교 불가/);
});

test("registry comparison hides all result details for another in-scope site or another ID", () => {
  const wrongSite = renderResult({ ...lookup, record: { ...active, siteId: otherSite } });
  const wrongId = renderResult({ ...lookup, id: "fixture-other-device" });
  assert.match(wrongSite, /role="alert"/);
  assert.equal(wrongId, wrongSite);
  for (const html of [wrongSite, wrongId]) {
    assert.doesNotMatch(html, /fixture-|조회 기기|활성 등록|기대 세대|data-testid="asset-lookup-result"/);
  }
});

type ControlProps = ComponentProps<typeof controlView.RegistryRecheck>;

function renderControl(overrides: Partial<ControlProps> = {}) {
  const props: ControlProps = {
    session, row, open: false,
    inventory: { getAssetLookup: async () => assert.fail("SSR must not request the registry") },
    onAccessError: () => assert.fail("SSR must not report an access error"),
    onToggle: () => assert.fail("SSR must not toggle the panel"),
    ...overrides,
  };
  return renderToStaticMarkup(createElement(controlView.RegistryRecheck, props));
}

test("closed registry control mounts no reader and exposes a collapsed button", () => {
  let requests = 0;
  const html = renderControl({
    inventory: { getAssetLookup: async () => { requests += 1; return { ok: true, data: lookup }; } },
  });
  const toggle = html.match(/<button\b[^>]*data-testid="registry-recheck-toggle"[^>]*>/)?.[0];
  assert.ok(toggle);
  assert.match(toggle, /\btype="button"/);
  assert.match(toggle, /\baria-expanded="false"/);
  const panelId = /\baria-controls="([^"]+)"/.exec(toggle)?.[1];
  assert.ok(panelId);
  const panel = html.match(/<[a-z][^>]*>/g)?.find(tag => tag.includes(` id="${panelId}"`));
  assert.ok(panel);
  assert.match(panel, /\shidden(?:[\s=>])/);
  assert.doesNotMatch(html, /role="status"|조회(?:하는)?\s+중|불러오는 중|registry-comparison|registry-recheck-retry/);
  assert.equal(requests, 0);
});

test("registry control stays hidden when opening is requested without lookup access", () => {
  const denied: Partial<ControlProps>[] = [
    { session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { session: { ...session, permissions: { ...session.permissions, organization: false } } },
    { row: { ...row, siteId: "fixture-outside-site" } },
    { inventory: {} },
  ];
  for (const overrides of denied) {
    assert.equal(renderControl({ ...overrides, open: true }), "");
  }
});
