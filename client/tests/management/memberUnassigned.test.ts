import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import type {
  ManagementSession, MemberScopeItem, MemberScopePage, MemberScopeQuery,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer;
let readMemberScopes: typeof import("../../src/components/management/MemberScopes.tsx").readMemberScopes;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ readMemberScopes } = await vite.ssrLoadModule("/src/components/management/MemberScopes.tsx"));
});

after(async () => { await vite?.close(); });

const siteId = "site";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00.000Z",
  scope: { sites: [{ id: siteId, label: "사업장" }], groups: [], os: [] },
};
const viewer: MemberScopeItem = { id: "viewer", label: "조회자", role: "viewer", siteIds: [] };
const general = { role: "viewer", siteId: null, member: null } as const;
const unassigned = { ...general, unassigned: true } as const;
const page: MemberScopePage = {
  ...general, scopeRevision: session.scopeRevision,
  counts: { admin: 0, viewer: 1 }, items: [viewer], nextCursor: null,
};
const selectedPage: MemberScopePage = { ...page, unassigned: true };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

function read(
  data: MemberScopePage,
  filters: Omit<MemberScopeQuery, "cursor" | "device" | "generation">,
  target?: { device: string; generation: number; siteId: string },
) {
  const { signal } = new AbortController();
  return readMemberScopes({
    session,
    onAccessError: () => assert.fail("unexpected access error"),
    deviceReaders: target ? {
      target, onRefreshDetail: () => assert.fail("read must not refresh device detail"),
    } : undefined,
    inventory: { listMemberScopes: async (query, context) => {
      assert.deepEqual(query, { ...filters, ...target, cursor: null });
      assert.equal(context.scopeRevision, session.scopeRevision);
      assert.equal(context.signal, signal);
      return { ok: true, data };
    } },
  }, filters, [null], signal);
}

test("unassigned reads accept matching pages and reject forged scope, rows, or counts", async () => {
  assert.deepEqual(await read(selectedPage, unassigned), { ok: true, data: selectedPage });
  assert.deepEqual(await read(page, general), { ok: true, data: page });

  for (const [label, forged] of Object.entries({
    "missing marker": page,
    "assigned viewer at a known site": { ...selectedPage, items: [{ ...viewer, siteIds: [siteId] }] },
    "nonzero admin count": { ...selectedPage, counts: { admin: 1, viewer: 1 } },
    "admin row": { ...selectedPage, items: [{ ...session.principal, siteIds: null }] },
  } satisfies Record<string, MemberScopePage>)) {
    assert.deepEqual(await read(forged, unassigned), unavailable, label);
  }
  assert.deepEqual(await read(selectedPage, general), unavailable, "unexpected marker");
});

test("unassigned reads enforce the team intersection", async () => {
  const filters = { ...unassigned, team: "ops" };
  const teamPage: MemberScopePage = {
    ...selectedPage, team: filters.team,
    teams: [{ id: "ops", label: "운영" }, { id: "sales", label: "영업" }],
    items: [{ ...viewer, teamIds: ["ops"] }],
  };
  assert.deepEqual(await read(teamPage, filters), { ok: true, data: teamPage });
  assert.deepEqual(await read({ ...teamPage, team: "sales" }, filters), unavailable);
  assert.deepEqual(await read({ ...teamPage, items: [{ ...viewer, teamIds: ["sales"] }] }, filters), unavailable);
});

test("device and grant-scoped reads reject unsolicited unassigned markers", async () => {
  const target = { device: "pc", generation: 2, siteId };
  const devicePage: MemberScopePage = { ...page, ...target, items: [{ ...viewer, siteIds: [siteId] }] };
  assert.deepEqual(await read(devicePage, general, target), { ok: true, data: devicePage });
  assert.deepEqual(await read({ ...devicePage, unassigned: true }, general, target), unavailable);

  const filters = { ...general, siteId, team: "ops", grant: "adcdc5f1-2475-4de2-8b68-671c99a586e6" };
  const grantPage: MemberScopePage = {
    ...devicePage, team: filters.team, grant: filters.grant,
    teams: [{ id: "ops", label: "운영" }],
    items: [{ ...viewer, siteIds: [siteId], teamIds: ["ops"] }],
  };
  assert.deepEqual(await read(grantPage, filters, target), { ok: true, data: grantPage });
  assert.deepEqual(await read({ ...grantPage, unassigned: true }, filters, target), unavailable);
});
