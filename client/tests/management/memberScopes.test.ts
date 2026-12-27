import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, InventoryResult, ManagementSession, MemberScopeItem, MemberScopePage,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer;
let view: typeof import("../../src/components/management/MemberScopes.tsx");
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/MemberScopes.tsx") as typeof view;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});

after(async () => { await vite?.close(); });

const sites = [
  { id: "서울 +&", label: "본사" }, { id: "서울 2", label: "본사" },
  { id: "부산", label: "부산" }, { id: "대전", label: "대전" },
];
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin-1", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00.000Z",
  scope: { sites, groups: [], os: [] },
};
const filters = { role: null, siteId: null, member: null };
const admin: MemberScopeItem = { id: "admin-1", label: "관리자", role: "admin", siteIds: null };
const viewer: MemberScopeItem = { id: "viewer-1", label: "  표시 이름  ", role: "viewer", siteIds: [] };
const page: MemberScopePage = {
  ...filters, scopeRevision: session.scopeRevision,
  counts: { admin: 1, viewer: 1 }, items: [admin, viewer], nextCursor: null,
};
const unexpected = () => assert.fail("unexpected access error");
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("SSR renders a collapsed control only for supported administrators", () => {
  const inventory = { listMemberScopes: async () => assert.fail("collapsed panel must not read") };
  const props = { inventory, session, onAccessError: unexpected };
  for (const hidden of [
    { ...props, inventory: {} },
    { ...props, session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { ...props, session: { ...session, permissions: { ...session.permissions, organization: false } } },
  ]) {
    assert.equal(renderToStaticMarkup(createElement(view.MemberScopes, hidden)), "");
  }
  const markup = renderToStaticMarkup(createElement(view.MemberScopes, props));
  assert.match(markup, /data-testid="member-scopes-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(markup, /data-testid="member-scopes-(row|role|site|id)"/);
});

test("rows distinguish all sites, no sites, and same-name sites by ID", () => {
  const labels = new Map(sites.map(({ id, label }) => [id, label]));
  const render = (item: MemberScopeItem) => renderToStaticMarkup(createElement(view.MemberScopeRow, {
    item, principalId: admin.id, sites: labels,
  }));
  assert.match(render(admin), /본인.*전체 사업장/);
  assert.match(render(viewer), /  표시 이름  .*viewer-1.*사업장 미배정/);
  const assigned = render({ ...viewer, siteIds: sites.map(site => site.id) });
  assert.match(assigned, /<details><summary>사업장 4곳<\/summary>/);
  assert.match(assigned, /본사 \(<bdi>서울 \+&amp;<\/bdi>\)/);
  assert.match(assigned, /본사 \(<bdi>서울 2<\/bdi>\)/);
});

test("scope verification includes sites with zero devices and rejects a whole page with an unknown site", async () => {
  const selected = { ...filters, siteId: sites[0].id };
  const data: MemberScopePage = { ...page, ...selected, items: [admin, { ...viewer, siteIds: [sites[0].id] }] };
  const read = async (response: MemberScopePage, activeSession = session, query = selected) =>
    view.readMemberScopes({
      session: activeSession, onAccessError: unexpected,
      inventory: { listMemberScopes: async request => {
        assert.deepEqual(request, { ...query, cursor: null });
        return { ok: true, data: response };
      } },
    }, query, [null], new AbortController().signal);

  assert.deepEqual(await read(data), { ok: true, data });
  assert.deepEqual(await read({ ...data, items: [admin, { ...viewer, siteIds: [sites[0].id, "unknown"] }] }), unavailable);
  assert.deepEqual(await read({ ...data, items: [admin, viewer] }), unavailable);
  assert.deepEqual(await read({ ...data, scopeRevision: "old" }), unavailable);
  assert.deepEqual(await read(page, { ...session, scope: { ...session.scope, sites: [] } }, filters),
    { ok: true, data: page });
});

test("page length and boundaries use the matching role count", async () => {
  const query = { ...filters, role: "viewer" as const };
  const rows = Array.from({ length: 21 }, (_, index) => ({
    ...viewer, id: `viewer-${String(index).padStart(2, "0")}`,
  }));
  const first = { ...page, ...query, counts: { admin: 5, viewer: 21 }, items: rows.slice(0, 20), nextCursor: "second" };
  const second = { ...first, items: rows.slice(20), nextCursor: null };
  const read = (data: MemberScopePage, cursors: readonly (string | null)[]) => view.readMemberScopes({
    session, onAccessError: unexpected,
    inventory: { listMemberScopes: async request => {
      assert.equal(request.cursor, cursors.at(-1));
      return { ok: true, data };
    } },
  }, query, cursors, new AbortController().signal);
  assert.equal((await read(first, [null])).ok, true);
  assert.equal((await read(second, [null, "second"])).ok, true);
  assert.deepEqual(await read(first, [null, "second"]), unavailable);
  assert.deepEqual(await read({ ...first, nextCursor: "x".repeat(513) }, [null]), unavailable);
  assert.deepEqual(await read({ ...second, nextCursor: "third" }, [null, "second"]), unavailable);
  assert.equal((await read({ ...second, counts: { admin: 5, viewer: 0 }, items: [] }, [null])).ok, true);
});

test("a canceled success is dropped while late authorization errors use the originating session guard", async () => {
  const replies: InventoryResult<MemberScopePage>[] = [
    { ok: true, data: page },
    { ok: false, error: { status: 401, code: "unauthenticated" } },
    { ok: false, error: { status: 403, code: "forbidden" } },
  ];
  for (const reply of replies) {
    for (const replaced of [false, true]) {
      const pending = Promise.withResolvers<InventoryResult<MemberScopePage>>();
      const controller = new AbortController();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (error: InventoryError) => errors.push(error) };
      const request = view.readMemberScopes({
        session, inventory: { listMemberScopes: () => pending.promise },
        onAccessError: error => reportSessionAccessError(current, origin, error),
      }, filters, [null], controller.signal);

      controller.abort();
      if (replaced) current = { ...current, session: {} };
      pending.resolve(reply);
      assert.deepEqual(await request, reply.ok ? unavailable : reply);
      assert.deepEqual(errors, reply.ok || replaced ? [] : [reply.error]);
    }
  }
});

const target = { device: "pc_1", generation: 2, siteId: sites[0].id };
const deviceReaders = { target, onRefreshDetail: unexpected };

test("device reader control renders closed without fetching", () => {
  const props = {
    inventory: { listMemberScopes: async () => assert.fail("collapsed panel must not read") },
    session, onAccessError: unexpected, deviceReaders,
  };
  assert.match(renderToStaticMarkup(createElement(view.MemberScopes, props)),
    /data-testid="device-readers-toggle"[^>]*aria-expanded="false"/);
  assert.equal(renderToStaticMarkup(createElement(view.MemberScopes, { ...props, inventory: {} })), "");
});

test("device reader target requires matching device, session site, and current generation", () => {
  const detail = {
    id: target.device, site: sites[0],
    reportControl: { id: target.device, generation: target.generation },
  };
  type DeviceDetail = Parameters<typeof view.deviceReaderTarget>[1];
  const read = (record: object, id = target.device) => view.deviceReaderTarget(id, record as DeviceDetail, session);
  assert.deepEqual(read(detail), target);
  assert.equal(read(detail, "other"), null);
  for (const change of [
    { site: { id: "unknown" } },
    { reportControl: undefined },
    { reportControl: { ...detail.reportControl, id: "other" } },
    { reportControl: { ...detail.reportControl, generation: 0 } },
    { enrollment: { generation: 1 } },
  ]) assert.equal(read({ ...detail, ...change }), null);
});

test("device reader pages retain the target and reject stale targets and extra viewer sites", async () => {
  const query = { ...filters, role: "viewer" as const };
  const row = { ...viewer, siteIds: [target.siteId] };
  const data = { ...page, ...query, ...target, counts: { admin: 1, viewer: 21 }, items: [row] };
  const read = (result: InventoryResult<MemberScopePage>, signal = new AbortController().signal) =>
    view.readMemberScopes({
      session, onAccessError: unexpected, deviceReaders,
      inventory: { listMemberScopes: async request => {
        assert.deepEqual(request, { ...query, ...target, cursor: "second" });
        return result;
      } },
    }, query, [null, "second"], signal);

  assert.deepEqual(await read({ ok: true, data }), { ok: true, data });
  assert.deepEqual(await read({ ok: true, data }, AbortSignal.abort()), unavailable);
  for (const change of [
    { device: undefined }, { generation: 1 }, { siteId: sites[1].id },
    ...[[], [sites[1].id], [target.siteId, sites[1].id], [target.siteId, target.siteId]]
      .map(siteIds => ({ items: [{ ...row, siteIds }] })),
  ]) assert.deepEqual(await read({ ok: true, data: { ...data, ...change } }), unavailable);

  const missing = { ok: false, error: { status: 404, code: "not-found" } } as const;
  assert.deepEqual(await read(missing), missing);
});
