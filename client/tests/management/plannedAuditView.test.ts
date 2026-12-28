import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { ManagementSession, OnboardingItem } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/PlannedAudit.tsx";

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
  view = await vite.ssrLoadModule("/src/components/management/PlannedAudit.tsx") as typeof View;
});

after(async () => { await vite?.close(); });

const session: ManagementSession = {
  organization: { id: "fixture-org", label: "테스트 조직" },
  principal: { id: "fixture-admin", label: "테스트 관리자", role: "admin" },
  permissions: { organization: true, clients: false },
  enrollmentAuditSupported: true,
  scopeRevision: "fixture-revision",
  syncedAt: "2026-12-27T00:00:00Z",
  scope: { sites: [{ id: "fixture-site", label: "테스트 사업장" }], groups: [], os: [] },
};
const row: OnboardingItem = {
  id: "planned-20", name: "테스트 기기", siteId: "fixture-site",
  generation: null, stage: "planned", collectionOutage: false,
};

type Props = ComponentProps<typeof View.PlannedAudit>;

function render(overrides: Partial<Props> = {}) {
  const props: Props = {
    session,
    row,
    open: false,
    inventory: { listEnrollmentAudit: async () => assert.fail("SSR must not request audit history") },
    onAccessError: () => assert.fail("SSR must not report an access error"),
    onToggle: () => assert.fail("SSR must not toggle the panel"),
    ...overrides,
  };
  return renderToStaticMarkup(createElement(view.PlannedAudit, props));
}

function assertDisclosure(html: string, open: boolean) {
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  const toggle = buttons.find(button => button.includes('data-testid="planned-audit-toggle"'));
  assert.ok(toggle);
  assert.match(toggle, new RegExp(`\\baria-expanded="${open}"`));
  const panelId = /\baria-controls="([^"]+)"/.exec(toggle)?.[1];
  assert.ok(panelId);
  if (open) {
    const panel = html.match(/<[a-z][^>]*>/g)?.find(tag => tag.includes(` id="${panelId}"`));
    assert.ok(panel);
    assert.doesNotMatch(panel, /\shidden(?:[\s=>])/);
    assert.match(html, /data-testid="planned-audit-panel"/);
  }
  for (const button of buttons) assert.match(button, /\stype="button"/);
  assert.doesNotMatch(html, /<form\b|\sformaction=/i);
}

test("collapsed planned audit provides a non-submitting toggle without mounting the reader", () => {
  const html = render();
  assertDisclosure(html, false);
  assert.doesNotMatch(html, /data-testid="planned-audit-(prev|next)"|불러오는 중|지문은 끝 12자리/);
});

test("expanded planned audit explains the limits and exposes no results before loading", () => {
  const html = render({ open: true });
  assertDisclosure(html, true);
  for (const text of [/세대/, /후보/, /승인\s*효력/, /등록\s*완료/, /지문[^<]*12자리/]) {
    assert.match(html, text);
  }
  assert.match(html, /role="status"[^>]*>[^<]*불러오는 중/);
  assert.doesNotMatch(html, /<ul\b|총\s*\d+건|조회 가능한 승인 내역이 없습니다/);
});

test("planned audit stays hidden even when open is requested without permission", () => {
  const { enrollmentAuditSupported: _supported, ...unsupportedSession } = session;
  const denied: Partial<Props>[] = [
    { session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { session: { ...session, permissions: { ...session.permissions, organization: false } } },
    { session: unsupportedSession },
    { inventory: {} },
    { row: { ...row, siteId: "outside-site" } },
  ];
  for (const overrides of denied) {
    assert.equal(render({ ...overrides, open: true }), "");
  }
});
