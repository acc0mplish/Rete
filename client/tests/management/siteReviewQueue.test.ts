import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, InventoryResult, ManagementSession, SiteReviewQueuePage,
} from "../../src/components/management/contracts.ts";
import type * as QueueView from "../../src/components/management/SiteReviewQueue.tsx";

let vite: ViteDevServer | undefined;
let view: typeof QueueView;
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/SiteReviewQueue.tsx") as typeof QueueView;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});
after(async () => { await vite?.close(); });

const sites = Array.from({ length: 11 }, (_, index) => ({
  id: `사업장-${index}`, label: index < 2 ? "서울" : `지점 ${index}`,
}));
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: false },
  scopeRevision: "revision",
  syncedAt: "2026-12-28T00:00:00.000Z",
  scope: { sites, groups: [], os: [] },
};
const page: SiteReviewQueuePage = {
  scopeRevision: session.scopeRevision,
  asOf: session.syncedAt,
  items: sites.map(({ id }, index) => ({
    siteId: id,
    status: index < 2 ? "new" : "mine",
    cause: index === 0 ? "collection-outage" : "report-delay",
    affected: 1,
  })),
};
const unexpected = () => assert.fail("unexpected queue operation");

test("only supported organization administrators see the initially closed queue", () => {
  const inventory = { getSiteReviewQueue: unexpected, getSiteReview: unexpected, reviewSite: unexpected };
  const render = (props: Parameters<typeof view.SiteReviewQueue>[0]) =>
    renderToStaticMarkup(createElement(view.SiteReviewQueue, props));
  const props = { inventory, session, onAccessError: unexpected };
  for (const unsupported of [
    { ...inventory, getSiteReviewQueue: undefined },
    { ...inventory, getSiteReview: undefined },
    { ...inventory, reviewSite: undefined },
  ]) {
    assert.equal(render({ ...props, inventory: unsupported }), "");
  }
  assert.equal(render({ ...props, session: { ...session, principal: { ...session.principal, role: "viewer" } } }), "");
  assert.equal(render({
    ...props, session: { ...session, permissions: { ...session.permissions, organization: false } },
  }), "");
  const html = render(props);
  assert.match(html, /data-testid="review-queue-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /review-queue-(refresh|row|watch)|queue-alerts/);
});

test("queue SSR preserves totals across AND filters and shows more after ten rows", () => {
  const props: Parameters<typeof view.SiteReviewQueueResults>[0] = {
    page,
    sites: view.reviewQueueSiteOptions(sites),
    filters: { status: "all", cause: "all" },
    limit: 10,
    onOpen: unexpected,
    onMore: unexpected,
  };
  const render = (overrides: Partial<typeof props> = {}) =>
    renderToStaticMarkup(createElement(view.SiteReviewQueueResults, { ...props, ...overrides }));
  const ids = (html: string) => [...html.matchAll(/data-testid="review-queue-row" data-site-id="([^"]+)"/g)]
    .map(match => match[1]);
  const html = render();
  assert.deepEqual(ids(html), sites.slice(0, 10).map(site => site.id));
  assert.match(html, /review-queue-more/);
  assert.match(html, /서울 \(사업장-0\).*서울 \(사업장-1\)/);
  assert.match(html, /영향 기기 합계<\/dt><dd>11대/);
  assert.match(html, /datetime="2026-12-28T00:00:00\.000Z"/i);
  assert.equal(ids(render({ limit: 20 })).length, 11);
  const filtered = render({ filters: { status: "new", cause: "report-delay" } });
  assert.deepEqual(ids(filtered), ["사업장-1"]);
  assert.match(filtered, /미확인<\/dt><dd>2곳/);
  assert.match(filtered, /영향 기기 합계<\/dt><dd>11대/);
  assert.match(render({ page: { ...page, items: [] } }), /확인할 사업장 진단이 없습니다/);
  assert.match(render({ filters: { status: "other", cause: "report-delay" } }), /필터에 해당하는 사업장이 없습니다/);
});

test("queue accepts exact scoped Unicode IDs and rejects an entire stale or unauthorized result", async () => {
  const signal = new AbortController().signal;
  const load = (data: SiteReviewQueuePage, errors: InventoryError[] = [], current = session) =>
    view.loadSiteReviewQueue({
      async getSiteReviewQueue(options) {
        assert.deepEqual(options, { scopeRevision: current.scopeRevision, signal });
        return { ok: true, data };
      },
    }, current, signal, error => errors.push(error));

  assert.deepEqual(await load(page), { ok: true, data: page });
  for (const data of [
    { ...page, scopeRevision: "old" },
    { ...page, items: [page.items[0], { ...page.items[1], siteId: " 사업장-1" }] },
  ]) {
    const errors: InventoryError[] = [];
    const forbidden = { status: 403, code: "forbidden" };
    assert.deepEqual(await load(data, errors), { ok: false, error: forbidden });
    assert.deepEqual(errors, [forbidden]);
  }
  const errors: InventoryError[] = [];
  const narrowed = { ...session, scope: { ...session.scope, sites: sites.slice(0, 1) } };
  assert.deepEqual(await load({ ...page, items: [page.items[0], page.items[0]] }, errors, narrowed),
    { ok: false, error: { status: 503, code: "unavailable" } });
  assert.deepEqual(errors, []);
});

test("queue requests change metadata only when watching and still validates scope", async () => {
  const signal = new AbortController().signal;
  const data = {
    ...page,
    items: page.items.map(item => ({ ...item, changeRevision: "a".repeat(64) })),
  };
  const errors: InventoryError[] = [];
  const load = (response: SiteReviewQueuePage) => view.loadSiteReviewQueue({
    async getSiteReviewQueue(options) {
      assert.deepEqual(options, { scopeRevision: session.scopeRevision, signal, includeChanges: true });
      return { ok: true, data: response };
    },
  }, session, signal, error => errors.push(error), true);

  assert.deepEqual(await load(data), { ok: true, data });
  const error = { status: 403, code: "forbidden" };
  assert.deepEqual(await load({ ...data, scopeRevision: "old" }), { ok: false, error });
  assert.deepEqual(errors, [error]);
});

test("queue forwards late authorization errors only to the originating session", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    for (const replaced of [false, true]) {
      const controller = new AbortController();
      const reply = Promise.withResolvers<InventoryResult<SiteReviewQueuePage>>();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (failure: InventoryError) => errors.push(failure) };
      const load = view.loadSiteReviewQueue({ getSiteReviewQueue: () => reply.promise },
        session, controller.signal, failure => reportSessionAccessError(current, origin, failure));
      controller.abort();
      if (replaced) current = { ...current, session: {} };
      reply.resolve({ ok: false, error });
      assert.deepEqual(await load, { ok: false, error });
      assert.deepEqual(errors, replaced ? [] : [error]);
    }
  }
});
