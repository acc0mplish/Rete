import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, InventoryResult, ManagementSession, TeamBookAuditItem, TeamBookAuditPage, TeamBookAuditQuery,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer;
let view: typeof import("../../src/components/management/TeamBookAudit.tsx");
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/TeamBookAudit.tsx") as typeof view;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});
after(async () => { await vite?.close(); });

const historicalSite = "  이전 사업장 + R&D  ";
const session: ManagementSession = {
  organization: { id: "fixture-org", label: "합성 조직" },
  principal: { id: "fixture-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "fixture-revision",
  syncedAt: "2026-12-27T00:00:00.000Z",
  scope: {
    sites: [
      { id: "fixture-site", label: "현재 사업장 이름" },
      { id: historicalSite, label: "이전 사업장 이름" },
    ],
    groups: [],
    os: [],
  },
};

const item: TeamBookAuditItem = {
  action: "revoke",
  recordedAt: "2026-12-27T00:00:00.000Z",
  expiresAt: "2026-12-27T00:55:00.000Z",
  id: "fixture-device",
  teamId: "fixture-team",
  siteId: "fixture-site",
  generation: 2,
  grantId: "00000000-0000-4000-8000-000000000001",
  actor: "admin",
};
const filters = { device: item.id, team: item.teamId, action: item.action };
const generationFilters = { ...filters, generation: item.generation };
const page: TeamBookAuditPage = {
  ...filters, scopeRevision: session.scopeRevision, total: 1, items: [item], nextCursor: null,
};
const unexpected = () => assert.fail("unexpected request or access error");
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("SSR shows a closed audit control for administrators with the audit API alone", () => {
  const props = { inventory: { listTeamBookAudit: async () => unexpected() }, session, onAccessError: unexpected };
  const markup = renderToStaticMarkup(createElement(view.TeamBookAudit, props));
  assert.match(markup, /data-testid="team-audit-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(markup, /data-testid="team-audit-(device|team|action|row)"/);
  for (const hidden of [
    { ...props, inventory: {} },
    { ...props, session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { ...props, session: { ...session, permissions: { ...session.permissions, organization: false } } },
  ]) {
    assert.equal(renderToStaticMarkup(createElement(view.TeamBookAudit, hidden)), "");
  }
});

test("SSR row shows historical IDs, generation, actor, and original expiry in KST", () => {
  const render = (row: TeamBookAuditItem) => renderToStaticMarkup(createElement(view.TeamBookAuditRow, { item: row }));
  const markup = render(item);
  assert.match(markup, /data-testid="team-audit-row".*회수/);
  for (const value of [item.id, item.teamId, item.siteId, item.grantId, "세대 2", "다른 관리자"]) {
    assert.ok(markup.includes(value), value);
  }
  assert.match(markup, /09:00:00 KST.*공유 당시 예정 만료.*09:55:00 KST/);
  assert.doesNotMatch(markup, /현재 사업장 이름|합성 관리자/);
  assert.match(render({ ...item, actor: "self" }), /기록 주체 본인/);
});

function read(
  data: TeamBookAuditPage,
  cursors: readonly (string | null)[] = [null],
  selected: Parameters<typeof view.readTeamBookAudit>[1] = filters,
) {
  const signal = new AbortController().signal;
  return view.readTeamBookAudit({
    session, onAccessError: unexpected,
    inventory: { listTeamBookAudit: async (query, request) => {
      assert.deepEqual(query, { ...selected, cursor: cursors.at(-1) });
      assert.deepEqual(request, { scopeRevision: session.scopeRevision, signal });
      return { ok: true, data };
    } },
  }, selected, cursors, signal);
}

test("preserves the exact historical site and supports each site and generation combination", async () => {
  const historicalItem = { ...item, siteId: historicalSite };
  const sitePage = { ...page, site: historicalSite, items: [historicalItem] };
  const siteFilters = { ...filters, site: historicalSite };
  const cases = [
    { selected: filters, data: page },
    { selected: generationFilters, data: { ...page, generation: item.generation } },
    { selected: siteFilters, data: sitePage },
    { selected: { ...generationFilters, site: historicalSite }, data: { ...sitePage, generation: item.generation } },
  ];
  for (const { selected, data } of cases) {
    assert.deepEqual(await read(data, [null], selected), { ok: true, data });
  }
  const empty = { ...sitePage, total: 0, items: [] };
  assert.deepEqual(await read(empty, [null], siteFilters), { ok: true, data: empty });
});

test("rejects invalid historical site filters before calling inventory", async () => {
  const signal = new AbortController().signal;
  for (const site of [undefined, null, 1, "", " \t", "other-site", historicalSite.trim()]) {
    const selected = { ...filters, site } as Parameters<typeof view.readTeamBookAudit>[1];
    const result = await view.readTeamBookAudit({
      session, onAccessError: unexpected,
      inventory: { listTeamBookAudit: async () => unexpected() },
    }, selected, [null], signal);
    assert.deepEqual(result, unavailable, JSON.stringify(site));
  }
});

test("rejects missing, changed, or unexpected site echoes and rows from another allowed site", async () => {
  const siteFilters = { ...filters, site: historicalSite };
  const historicalItem = { ...item, siteId: historicalSite };
  const historicalPage = { ...page, items: [historicalItem] };
  const sitePage = { ...historicalPage, site: historicalSite };
  for (const data of [
    historicalPage,
    { ...sitePage, site: historicalSite.trim() },
    { ...sitePage, site: item.siteId },
    { ...sitePage, total: 2, items: [historicalItem, item] },
  ]) {
    assert.deepEqual(await read(data, [null], siteFilters), unavailable);
  }
  assert.deepEqual(await read(sitePage), unavailable);
  assert.deepEqual(await read(historicalPage), { ok: true, data: historicalPage });
});

test("rejects an entire page with out-of-scope rows or mismatched filters or revision", async () => {
  assert.deepEqual(await read(page), { ok: true, data: page });
  for (const patch of [
    { siteId: "other-site" }, { id: "other-device" }, { teamId: "other-team" }, { action: "share" },
  ] as const) {
    assert.deepEqual(await read({ ...page, total: 2, items: [item, { ...item, ...patch }] }), unavailable);
  }
  assert.deepEqual(await read({ ...page, scopeRevision: "old" }), unavailable);
  assert.deepEqual(await read({ ...page, team: null }), unavailable);
});

test("enforces cursor shape, page size, and cursor history for 20+1 rows", async () => {
  const cursor = "fixture.cursor";
  const first = {
    ...page, total: 21, nextCursor: cursor,
    items: Array.from({ length: 20 }, (_, index) => ({
      ...item, grantId: `00000000-0000-4000-8000-${String(index + 2).padStart(12, "0")}`,
    })),
  };
  const second = { ...page, total: 21 };
  assert.equal((await read(first)).ok, true);
  assert.equal((await read(second, [null, cursor])).ok, true);
  assert.deepEqual(await read(first, [null, cursor]), unavailable);
  for (const nextCursor of [null, "one-part", "a.b.c", "a." + "b".repeat(511)]) {
    assert.deepEqual(await read({ ...first, nextCursor }), unavailable);
  }
  assert.deepEqual(await read({ ...first, total: 41 }, [null, cursor]), unavailable);
});

test("fixed device overrides the draft device and keeps the selected historical generation across pages", async () => {
  const fixedDevice = { id: item.id, generation: item.generation + 1 };
  const draft = { ...generationFilters, device: "other-device" };
  const cursor = "fixture.generation";
  const first = {
    ...page, generation: item.generation, total: 21, nextCursor: cursor,
    items: Array.from({ length: 20 }, (_, index) => ({
      ...item, grantId: `00000000-0000-4000-8000-${String(index + 2).padStart(12, "0")}`,
    })),
  };
  const second = { ...page, generation: item.generation, total: 21 };
  const signal = new AbortController().signal;
  const queries: TeamBookAuditQuery[] = [];
  const props: Parameters<typeof view.readTeamBookAudit>[0] = {
    session, fixedDevice, onAccessError: unexpected,
    inventory: { listTeamBookAudit: async (query, request) => {
      queries.push(query);
      assert.deepEqual(request, { scopeRevision: session.scopeRevision, signal });
      return { ok: true, data: query.cursor === null ? first : second };
    } },
  };
  assert.deepEqual(await view.readTeamBookAudit(props, draft, [null], signal), { ok: true, data: first });
  assert.deepEqual(await view.readTeamBookAudit(props, draft, [null, cursor], signal), { ok: true, data: second });
  assert.deepEqual(queries, [
    { ...generationFilters, cursor: null },
    { ...generationFilters, cursor },
  ]);
});

test("rejects missing or mismatched generation echoes and mixed generations", async () => {
  const selected = { ...page, generation: item.generation };
  const mixed = { ...selected, total: 2, items: [item, { ...item, generation: item.generation + 1 }] };
  const signal = new AbortController().signal;
  for (const data of [page, { ...selected, generation: item.generation + 1 }, mixed]) {
    const result = await view.readTeamBookAudit({
      session, onAccessError: unexpected,
      inventory: { listTeamBookAudit: async () => ({ ok: true, data }) },
    }, generationFilters, [null], signal);
    assert.deepEqual(result, unavailable);
  }
  assert.deepEqual(await read(selected), unavailable);
});

test("rejects a generation without an effective device before calling inventory", async () => {
  const draft = { ...generationFilters, device: null };
  const result = await view.readTeamBookAudit({
    session, onAccessError: unexpected,
    inventory: { listTeamBookAudit: async () => unexpected() },
  }, draft, [null], new AbortController().signal);
  assert.deepEqual(result, unavailable);
});

test("ordinary audit reader rejects injected grant filters before calling inventory", async () => {
  for (const grant of [item.grantId, undefined]) {
    const selected = { ...generationFilters, site: item.siteId, action: null, grant };
    const result = await view.readTeamBookAudit({
      session, onAccessError: unexpected,
      inventory: { listTeamBookAudit: async () => unexpected() },
    }, selected, [null], new AbortController().signal);
    assert.deepEqual(result, unavailable);
  }
});

test("ordinary audit reader rejects pages carrying a grant echo", async () => {
  const selected = { ...generationFilters, site: item.siteId, action: null };
  const ordinary = { ...page, ...selected, items: [], total: 0 };
  assert.deepEqual(await read(ordinary, [null], selected), { ok: true, data: ordinary });
  for (const grant of [item.grantId, undefined]) {
    const mixed = { ...ordinary, grant };
    assert.deepEqual(await read(mixed, [null], selected), unavailable);
  }
});

test("canceled reads discard success and report 401/403 only to the originating active session", async () => {
  const selected = { ...page, generation: item.generation };
  const replies: InventoryResult<TeamBookAuditPage>[] = [
    { ok: true, data: selected },
    { ok: false, error: { status: 401, code: "unauthenticated" } },
    { ok: false, error: { status: 403, code: "forbidden" } },
  ];
  for (const result of replies) {
    for (const replaced of [false, true]) {
      const pending = Promise.withResolvers<InventoryResult<TeamBookAuditPage>>();
      const controller = new AbortController();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (error: InventoryError) => errors.push(error) };
      const request = view.readTeamBookAudit({
        session, inventory: { listTeamBookAudit: () => pending.promise },
        onAccessError: error => reportSessionAccessError(current, origin, error),
      }, generationFilters, [null], controller.signal);

      controller.abort();
      if (replaced) current = { ...current, session: {} };
      pending.resolve(result);
      assert.deepEqual(await request, result.ok ? unavailable : result);
      assert.deepEqual(errors, result.ok || replaced ? [] : [result.error]);
    }
  }
});
