import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, InventoryResult, ManagementSession, ServiceAuditSummary,
} from "../../src/components/management/contracts.ts";
import type * as AuditView from "../../src/components/management/ServiceAuditSummary.tsx";

let vite: ViteDevServer | undefined;
let view: typeof AuditView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/ServiceAuditSummary.tsx") as typeof AuditView;
});
after(async () => { await vite?.close(); });

const summary: ServiceAuditSummary = {
  scopeRevision: "revision",
  from: "2026-12-27T00:00:00.000Z",
  asOf: "2026-12-28T00:00:00.000Z",
  items: (["inventory:read", "report-watches:read", "policy-evidence:read"] as const)
    .map(action => ({ action, ok: 0, denied: 0, invalidQuery: 0, cursorExpired: 0, returnedCount: 0, lastAt: null })),
};
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: false },
  scopeRevision: summary.scopeRevision,
  syncedAt: summary.asOf,
  scope: { sites: [], groups: [], os: [] },
};

test("only supported organization administrators see the initially collapsed audit summary", () => {
  const onAccessError = () => assert.fail("collapsed audit must not report access errors");
  const inventory = { getServiceAuditSummary: async () => assert.fail("collapsed audit must not issue a request") };
  for (const props of [
    { inventory: {}, session },
    { inventory, session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { inventory, session: { ...session, permissions: { ...session.permissions, organization: false } } },
  ]) {
    assert.equal(renderToStaticMarkup(createElement(view.ServiceAuditSummary, { ...props, onAccessError })), "");
  }
  const collapsed = renderToStaticMarkup(createElement(view.ServiceAuditSummary, { inventory, session, onAccessError }));
  assert.match(collapsed, /data-testid="service-audit-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /service-audit-(refresh|row)"/);
});

test("zero requests retain all three rows and show the empty state", () => {
  const html = renderToStaticMarkup(createElement(view.ServiceAuditResults, { summary }));
  assert.equal([...html.matchAll(/data-testid="service-audit-row"/g)].length, 3);
  assert.match(html, /집계 범위에 해당하는 요청이 없습니다/);
  assert.match(html, /기기 목록 조회.*보고 작업 조회.*정책 근거 조회/);
  assert.match(html, /반환 행 합계<\/dt><dd>0<\/dd>/);
  assert.match(html, /마지막 요청<\/dt><dd>없음<\/dd>/);
});

test("denied-only activity displays the latest request time and is not empty", () => {
  const html = renderToStaticMarkup(createElement(view.ServiceAuditResults, {
    summary: { ...summary, items: summary.items.map(row => ({ ...row, denied: 1, lastAt: summary.asOf })) },
  }));
  assert.doesNotMatch(html, /집계 범위에 해당하는 요청이 없습니다/);
  assert.match(html, /거부<\/dt><dd>1<\/dd>/);
  assert.match(html, /마지막 요청<\/dt><dd><time datetime="2026-12-28T00:00:00\.000Z">/i);
});

test("error filters retain only rows with a positive count for the selected error", () => {
  const active = {
    ...summary,
    items: summary.items.map((row, index) => ({
      ...row, lastAt: summary.asOf, denied: Number(index === 0), invalidQuery: Number(index === 1),
    })),
  };
  for (const [filter, label] of [["denied", "기기 목록 조회"], ["invalidQuery", "보고 작업 조회"]] as const) {
    const html = renderToStaticMarkup(createElement(view.ServiceAuditResults, { summary: active, filter }));
    assert.equal([...html.matchAll(/data-testid="service-audit-row"/g)].length, 1);
    assert.ok(html.includes(`<h3>${label}</h3>`));
  }
  const html = renderToStaticMarkup(createElement(view.ServiceAuditResults, { summary: active, filter: "cursorExpired" }));
  assert.doesNotMatch(html, /data-testid="service-audit-row"/);
  assert.match(html, /선택한 오류가 발생한 작업이 없습니다/);
});

test("audit loader checks the exact site even when the scope revision matches", async () => {
  const siteId = " 서울.1 + & ";
  const signal = new AbortController().signal;
  for (const [requested, returned] of [
    [siteId, siteId], [siteId, undefined], [siteId, siteId.trim()], [undefined, siteId],
  ] as const) {
    const data = { ...summary, ...(returned !== undefined && { siteId: returned }) };
    const result = await view.loadServiceAuditSummary({
      async getServiceAuditSummary(options) {
        assert.deepEqual(options, { scopeRevision: session.scopeRevision, signal,
          ...(requested !== undefined && { siteId: requested }) });
        return { ok: true, data };
      },
    }, session.scopeRevision, signal, () => assert.fail("site mismatch is unavailable"), requested);
    assert.deepEqual(result, requested === returned
      ? { ok: true, data }
      : { ok: false, error: { status: 503, code: "unavailable" } });
  }
});

test("late 401 and 403 still reach the session guard after a request is aborted", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    const controller = new AbortController();
    const reply = Promise.withResolvers<InventoryResult<ServiceAuditSummary>>();
    const errors: InventoryError[] = [];
    const request = view.loadServiceAuditSummary({
      getServiceAuditSummary(options) {
        assert.deepEqual(options, { scopeRevision: session.scopeRevision, signal: controller.signal });
        return reply.promise;
      },
    }, session.scopeRevision, controller.signal, failure => errors.push(failure));

    controller.abort();
    reply.resolve({ ok: false, error });
    assert.deepEqual(await request, { ok: false, error });
    assert.deepEqual(errors, [error]);
  }
});

test("a stale scope returned by an inventory implementation becomes an access error", async () => {
  const errors: InventoryError[] = [];
  const result = await view.loadServiceAuditSummary({
    getServiceAuditSummary: async () => ({ ok: true, data: { ...summary, scopeRevision: "old" } }),
  }, session.scopeRevision, new AbortController().signal, failure => errors.push(failure));
  assert.deepEqual(result, { ok: false, error: { status: 403, code: "forbidden" } });
  assert.deepEqual(errors, [{ status: 403, code: "forbidden" }]);
});
