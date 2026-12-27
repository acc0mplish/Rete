import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { EnrollmentAuditItem, EnrollmentAuditPage, ManagementSession } from "../../src/components/management/contracts.ts";
import type * as AuditView from "../../src/components/management/EnrollmentAudit.tsx";
import type * as AuditLoader from "../../src/components/management/useEnrollmentAudit.ts";

let vite: ViteDevServer | undefined;
let view: typeof AuditView;
let loader: typeof AuditLoader;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/EnrollmentAudit.tsx") as typeof AuditView;
  loader = await vite.ssrLoadModule("/src/components/management/useEnrollmentAudit.ts") as typeof AuditLoader;
});

after(async () => { await vite?.close(); });

const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "system", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: false },
  enrollmentAuditSupported: true,
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00.000Z",
  scope: { sites: [{ id: "서울 지점", label: "사업장" }], groups: [], os: [] },
};

const row: EnrollmentAuditItem = {
  eventId: "a".repeat(64), id: "audit11", siteId: "서울 지점", action: "approve", actor: "system",
  recordedAt: session.syncedAt, fingerprintSuffix: "abcdef123456",
};
const page: EnrollmentAuditPage = {
  scopeRevision: session.scopeRevision, total: 1, items: [row], nextCursor: null,
};

test("only supported administrators can manually open audit history", () => {
  const onAccessError = () => assert.fail("collapsed audit must not report access errors");
  const inventory = { listEnrollmentAudit: async () => assert.fail("collapsed audit must not read history") };
  for (const props of [
    { inventory: {}, session },
    { inventory, session: { ...session, enrollmentAuditSupported: undefined } },
    { inventory, session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { inventory, session: { ...session, permissions: { ...session.permissions, organization: false } } },
  ]) {
    assert.equal(renderToStaticMarkup(createElement(view.EnrollmentAudit, { ...props, onAccessError })), "");
  }
  const collapsed = renderToStaticMarkup(createElement(view.EnrollmentAudit, { inventory, session, onAccessError }));
  assert.match(collapsed, /data-testid="enrollment-audit-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /data-testid="enrollment-audit-device"/);
});

test("audit rows distinguish an administrator named system from invalidation", () => {
  const site = "사업장 (서울 지점)";
  const approved = renderToStaticMarkup(createElement(view.EnrollmentAuditRow, { row, site }));
  const invalidated = renderToStaticMarkup(createElement(view.EnrollmentAuditRow, {
    row: { ...row, action: "invalidate", actor: null }, site,
  }));
  assert.match(approved, /주체 관리자 ID system/);
  assert.match(invalidated, /주체 시스템/);
  assert.doesNotMatch(invalidated, /관리자 ID/);
  assert.match(approved, /사업장 \(서울 지점\)/);
  assert.match(approved, /지문 끝 12자리 <code>abcdef123456<\/code>/);
  assert.doesNotMatch(approved, /[0-9a-f]{64}/);
});

test("audit pages reject stale scopes, removed sites and mismatched filters", () => {
  const filter = { device: row.id, site: row.siteId, action: row.action };
  const check = (data: EnrollmentAuditPage, filters = filter) =>
    loader.scopeEnrollmentAuditPage(data, session, filters, [null]);
  assert.ok(check(page).ok);
  assert.equal(check({ ...page, scopeRevision: "old" }).ok, false);
  assert.equal(check({ ...page, items: [{ ...row, siteId: "removed" }] }, {
    ...filter, site: "removed",
  }).ok, false);
  assert.equal(check(page, { ...filter, device: "audit1" }).ok, false);
});

test("audit pages enforce cursors and counts for 20 plus 1 rows", () => {
  const first = { ...page, total: 21, nextCursor: "second",
    items: Array.from({ length: 20 }, (_, index) => ({ ...row, eventId: index.toString(16).padStart(64, "0") })) };
  const last = { ...page, total: 21 };
  const empty = { ...page, total: 0, items: [] };
  const check = (data: EnrollmentAuditPage, cursors: (string | null)[]) =>
    loader.scopeEnrollmentAuditPage(data, session, loader.EMPTY_AUDIT_FILTERS, cursors);
  assert.ok(check(first, [null]).ok);
  assert.ok(check(last, [null, "second"]).ok);
  assert.ok(check(empty, [null]).ok);
  assert.equal(check(first, [null, "second"]).ok, false);
  assert.equal(check({ ...first, total: 41, nextCursor: "third" }, [null, "second"]).ok, true);
  assert.equal(check({ ...first, total: 41 }, [null, "second"]).ok, false);
  assert.equal(check({ ...first, nextCursor: null }, [null]).ok, false);
  assert.equal(check(last, [null]).ok, false);
  assert.equal(check(empty, [null, "second"]).ok, false);
});
