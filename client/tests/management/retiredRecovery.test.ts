import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { ManagementSession, RetiredPage } from "../../src/components/management/contracts.ts";
import type * as RetiredView from "../../src/components/management/RetiredInventory.tsx";
import type * as RetiredLoader from "../../src/components/management/useRetiredInventory.ts";

let vite: ViteDevServer | undefined;
let RetiredList: typeof RetiredView.RetiredList;
let scopeRetiredPage: typeof RetiredLoader.scopeRetiredPage;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ RetiredList } = await vite.ssrLoadModule("/src/components/management/RetiredInventory.tsx"));
  ({ scopeRetiredPage } = await vite.ssrLoadModule("/src/components/management/useRetiredInventory.ts"));
});

after(async () => {
  await vite?.close();
});

const now = "2026-12-27T00:00:00Z";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "account", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: now,
  scope: { sites: [{ id: "allowed", label: "사업장" }], groups: [], os: [] },
};
const supported = { ...session, fieldRecoverySupported: true } satisfies ManagementSession;

function renderList(session: ManagementSession) {
  return renderToStaticMarkup(createElement(RetiredList, {
    session,
    inventory: { listRetired: async () => assert.fail("SSR must not query") },
    onAccessError: () => assert.fail("SSR must not report an access error"),
  }));
}

test("retired recovery checkbox is initially unchecked for supported organization administrators", () => {
  const html = renderList(supported);
  const checkbox = html.match(/<input\b[^>]*\bdata-testid="retired-recovery"[^>]*>/)?.[0];
  assert.ok(checkbox);
  assert.match(checkbox, /\btype="checkbox"/);
  assert.doesNotMatch(checkbox, /\schecked(?:[\s=/>])/);
  assert.match(html, /퇴역 당시 현장 회수 기록 포함/);
});

test("retired recovery checkbox is hidden without support or organization admin access", () => {
  for (const [label, account] of Object.entries({
    unsupported: session,
    nonAdmin: { ...supported, principal: { ...session.principal, role: "member" } },
    noOrganizationAccess: { ...supported, permissions: { ...session.permissions, organization: false } },
  })) {
    assert.doesNotMatch(renderList(account), /data-testid="retired-recovery"/, label);
  }
});

const page = {
  scopeRevision: session.scopeRevision,
  generation: 2,
  total: 21,
  nextCursor: null,
  items: [{
    id: "device",
    generation: 2,
    siteId: "allowed",
    retiredAt: now,
    events: [{ kind: "retired", generation: 2, siteId: "allowed", recordedAt: now }],
  }],
} satisfies RetiredPage;
const cursors = [null, "second-page"];
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("scoped later retired pages must match both generation and recovery selections", () => {
  const [row] = page.items;
  const withRecovery = {
    ...page, recovery: true, items: [{ ...row, recoveryAtRetirement: "confirmed" }],
  } satisfies RetiredPage;
  assert.deepEqual(scopeRetiredPage(withRecovery, supported, cursors, 2, true), {
    ok: true, data: withRecovery,
  });
  assert.deepEqual(scopeRetiredPage(page, supported, cursors, 2, true), unavailable);
  assert.deepEqual(scopeRetiredPage({ ...page, recovery: true }, supported, cursors, 2, true), unavailable);
  assert.deepEqual(scopeRetiredPage(withRecovery, supported, cursors, 3, true), unavailable);
  assert.deepEqual(scopeRetiredPage(withRecovery, supported, cursors, 2), unavailable);
  assert.deepEqual(scopeRetiredPage({ ...page, items: withRecovery.items }, supported, cursors, 2), unavailable);
  assert.deepEqual(scopeRetiredPage(page, supported, cursors, 2), { ok: true, data: page });
});
