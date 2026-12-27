import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { ManagementSession, MemberScopeItem, MemberScopePage } from "../../src/components/management/contracts.ts";

let vite: ViteDevServer;
let scopes: typeof import("../../src/components/management/MemberScopes.tsx");
let teamView: typeof import("../../src/components/management/MemberTeamFilter.tsx");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  scopes = await vite.ssrLoadModule("/src/components/management/MemberScopes.tsx") as typeof scopes;
  teamView = await vite.ssrLoadModule("/src/components/management/MemberTeamFilter.tsx") as typeof teamView;
});

after(async () => { await vite?.close(); });

const teams = [{ id: "a", label: "운영" }, { id: "b", label: "운영" }];
const member: MemberScopeItem = { id: "admin", label: "관리자", role: "admin", siteIds: null };
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: member.id, label: member.label, role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00.000Z",
  scope: { sites: [], groups: [], os: [] },
};
const filters = { role: null, siteId: null, member: null };
const legacyPage: MemberScopePage = {
  ...filters, scopeRevision: session.scopeRevision,
  counts: { admin: 1, viewer: 0 }, items: [member], nextCursor: null,
};

test("team filter and rows render duplicate names with IDs, and distinguish no membership", () => {
  const filter = renderToStaticMarkup(createElement(teamView.MemberTeamFilter, {
    teams, value: "~", onChange: () => assert.fail("SSR must not change filters"),
  }));
  assert.match(filter, /data-testid="member-teams-filter"/);
  assert.match(filter, /value="\*">전체 팀/);
  assert.match(filter, /value="~" selected="">팀 미소속/);
  assert.match(filter, /운영 \(a\).*운영 \(b\)/);

  const row = (teamIds?: string[], deviceScoped = false) => renderToStaticMarkup(createElement(scopes.MemberScopeRow, {
    item: { ...member, teamIds }, principalId: member.id, sites: new Map(),
    teams: new Map(teams.map(({ id, label }) => [id, label])), deviceScoped,
  }));
  assert.match(row(["a", "b"]), /data-testid="member-teams-row".*운영<\/bdi> \(<bdi>a<\/bdi>\).*운영<\/bdi> \(<bdi>b<\/bdi>\)/);
  assert.match(row([]), /data-testid="member-teams-row">팀 미소속/);
  assert.doesNotMatch(row(), /member-teams-row/);
  assert.match(row(["a", "b"], true), /근거 · 전체 사업장 열람.*member-teams-row.*<bdi>a<\/bdi>.*<bdi>b<\/bdi>/);
  assert.match(row([], true), /근거 · 전체 사업장 열람.*member-teams-row">팀 미소속/);
  assert.doesNotMatch(row(undefined, true), /member-teams-row/);
});

test("device team reads keep the target fixed and reject stale or out-of-scope results", async () => {
  const target = { device: "device", generation: 2, siteId: "site" };
  const deviceSession = { ...session, scope: { ...session.scope, sites: [
    { id: target.siteId, label: "사업장" }, { id: "other", label: "다른 사업장" },
  ] } };
  const viewer: MemberScopeItem = { id: "viewer", label: "조회자", role: "viewer", siteIds: [target.siteId] };
  const devicePage: MemberScopePage = {
    ...legacyPage, ...target, counts: { admin: 0, viewer: 1 }, items: [viewer],
  };
  const selectedPage: MemberScopePage = { ...devicePage, team: "a", teams, items: [{ ...viewer, teamIds: ["a", "b"] }] };
  const read = (data: MemberScopePage, team?: string, controller = new AbortController()) => scopes.readMemberScopes({
    session: deviceSession,
    onAccessError: () => assert.fail("unexpected access error"),
    deviceReaders: { target, onRefreshDetail: () => assert.fail("unexpected refresh") },
    inventory: { listMemberScopes: async query => {
      assert.deepEqual(query, { ...filters, ...target, cursor: null, ...(team === undefined ? {} : { team }) });
      return { ok: true, data };
    } },
  }, team === undefined ? filters : { ...filters, team }, [null], controller.signal);

  assert.equal((await read(devicePage)).ok, true);
  assert.equal((await read(selectedPage, "a")).ok, true);
  assert.equal((await read({ ...selectedPage, team: "*" }, "*")).ok, true);
  assert.equal((await read({ ...selectedPage, team: "~", items: [{ ...viewer, teamIds: [] }] }, "~")).ok, true);
  assert.equal((await read(selectedPage)).ok, false);
  assert.equal((await read(devicePage, "a")).ok, false);
  assert.equal((await read({ ...selectedPage, device: "previous" }, "a")).ok, false);
  assert.equal((await read({ ...selectedPage, generation: 1 }, "a")).ok, false);
  assert.equal((await read({ ...selectedPage, siteId: "other" }, "a")).ok, false);
  assert.equal((await read({ ...selectedPage, items: [{ ...viewer, siteIds: ["site", "other"], teamIds: ["a"] }] }, "a")).ok, false);
  const controller = new AbortController();
  const pending = read(selectedPage, "a", controller);
  controller.abort();
  assert.equal((await pending).ok, false);
});

test("team requests require matching response metadata and membership before rendering", async () => {
  const selected = { ...filters, team: "a" };
  const selectedPage = { ...legacyPage, team: "a", teams, items: [{ ...member, teamIds: ["a", "b"] }] };
  const read = (data: MemberScopePage, active: typeof filters & { team?: string }) =>
    scopes.readMemberScopes({
      session,
      onAccessError: () => assert.fail("unexpected access error"),
      inventory: { listMemberScopes: async query => {
        assert.deepEqual(query, { ...active, cursor: null });
        return { ok: true, data };
      } },
    }, active, [null], new AbortController().signal);
  assert.equal((await read(selectedPage, selected)).ok, true);
  assert.equal((await read(legacyPage, filters)).ok, true);
  assert.equal((await read(legacyPage, selected)).ok, false);
  assert.equal((await read(selectedPage, filters)).ok, false);
  assert.equal((await read({ ...selectedPage, items: [{ ...member, teamIds: ["a", "unknown"] }] }, selected)).ok, false);
  assert.equal((await read({ ...selectedPage, items: [{ ...member, teamIds: ["b"] }] }, selected)).ok, false);
});
