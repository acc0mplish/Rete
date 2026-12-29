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

const sites = [{ id: "site", label: "본사" }, { id: "branch", label: "지점" }];
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: "2026-12-27T00:00:00.000Z",
  scope: { sites, groups: [], os: [] },
};
const viewer = { id: "viewer", label: "조회자", role: "viewer", siteIds: ["site", "branch"] } as const;
const general = { role: "viewer", siteId: null, member: null } as const;
const withCounts = { ...general, deviceCounts: true } as const;
const page: MemberScopePage = {
  ...general, scopeRevision: session.scopeRevision,
  counts: { admin: 0, viewer: 1 }, items: [viewer], nextCursor: null,
};
const counted: MemberScopePage = { ...page, deviceCounts: true, items: [{ ...viewer, deviceCount: 5 }] };
const target = { device: "pc", generation: 2, siteId: "site" };
const shareGrant = "adcdc5f1-2475-4de2-8b68-671c99a586e6";
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const unexpected = () => assert.fail("unexpected access error or device detail refresh");

function read(
  data: MemberScopePage,
  filters: Omit<MemberScopeQuery, "cursor" | "device" | "generation">,
  deviceTarget?: typeof target,
) {
  const { signal } = new AbortController();
  return readMemberScopes({
    session, onAccessError: unexpected,
    deviceReaders: deviceTarget ? { target: deviceTarget, onRefreshDetail: unexpected } : undefined,
    inventory: { listMemberScopes: async (query, context) => {
      assert.deepEqual(query, { ...filters, ...deviceTarget, cursor: null });
      assert.equal(context.scopeRevision, session.scopeRevision);
      assert.equal(context.signal, signal);
      return { ok: true, data };
    } },
  }, filters, [null], signal);
}

test("member reads accept requested totals and preserve the plain response", async () => {
  assert.deepEqual(await read(counted, withCounts), { ok: true, data: counted });
  assert.deepEqual(await read(page, general), { ok: true, data: page });
  const selected = { ...counted, siteId: "site", items: [{ ...viewer, deviceCount: 2 }] };
  assert.deepEqual(await read(selected, { ...withCounts, siteId: "site" }), { ok: true, data: selected });
});

test("member reads reject missing, invalid, and unsolicited counts", async () => {
  assert.deepEqual(await read({ ...page, items: counted.items }, withCounts), unavailable);
  assert.deepEqual(await read({ ...counted, items: page.items }, withCounts), unavailable);
  for (const deviceCount of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "5", null]) {
    const item = { ...viewer, deviceCount } as MemberScopeItem;
    assert.deepEqual(await read({ ...counted, items: [item] }, withCounts), unavailable, String(deviceCount));
  }
  assert.deepEqual(await read({ ...page, deviceCounts: true }, general), unavailable);
  assert.deepEqual(await read({ ...page, items: counted.items }, general), unavailable);
});

test("unassigned viewers must have zero devices even without the unassigned filter", async () => {
  const item = { ...viewer, siteIds: [], deviceCount: 0 };
  const data = { ...counted, items: [item] };
  for (const filters of [withCounts, { ...withCounts, unassigned: true } as const]) {
    const result = { ...data, ...filters };
    assert.deepEqual(await read(result, filters), { ok: true, data: result });
    assert.deepEqual(await read({ ...result, items: [{ ...item, deviceCount: 1 }] }, filters), unavailable);
  }
});

test("member reads validate presence echoes and row counts independently of inventory", async () => {
  for (const devicePresence of ["empty", "present"] as const) {
    const filters = { ...withCounts, devicePresence };
    const deviceCount = devicePresence === "empty" ? 0 : 5;
    const item = { ...viewer, deviceCount };
    const data = { ...counted, devicePresence, items: [item] };
    assert.deepEqual(await read(data, filters), { ok: true, data });
    assert.deepEqual(await read(data, withCounts), unavailable);
    assert.deepEqual(await read(counted, filters), unavailable);
    const opposite = devicePresence === "empty" ? "present" : "empty";
    assert.deepEqual(await read({ ...data, devicePresence: opposite }, filters), unavailable);
    assert.deepEqual(await read({ ...data, items: [{ ...item, deviceCount: deviceCount === 0 ? 1 : 0 }] }, filters), unavailable);
  }
});

test("member reads reject presence without counts and contradictory unassigned totals", async () => {
  const withoutCounts = { ...general, devicePresence: "empty" } as const;
  const echoed = { ...page, ...withoutCounts };
  assert.deepEqual(await read(echoed, withoutCounts), unavailable);
  const undefinedPresence = { ...withCounts, devicePresence: undefined } as unknown as typeof withCounts;
  assert.deepEqual(await read(counted, undefinedPresence), unavailable);

  const filters = { ...withCounts, unassigned: true, devicePresence: "present" } as const;
  const data = { ...counted, ...filters, counts: { admin: 0, viewer: 0 }, items: [] };
  assert.deepEqual(await read(data, filters), { ok: true, data });
  assert.deepEqual(await read({ ...data, counts: { admin: 0, viewer: 1 } }, filters), unavailable);
});

test("device and share reader requests remain isolated from member totals", async () => {
  const deviceReader = { ...viewer, siteIds: [target.siteId] };
  const team = { id: "ops", label: "운영" };
  const shareFilters = { ...general, siteId: target.siteId, grant: shareGrant, team: team.id };
  for (const { filters, item, teams } of [
    { filters: general, item: deviceReader },
    { filters: shareFilters, item: { ...deviceReader, teamIds: [team.id] }, teams: [team] },
  ]) {
    const data = { ...page, ...filters, ...target, items: [item], ...(teams ? { teams } : {}) };
    assert.deepEqual(await read(data, filters, target), { ok: true, data });
    assert.deepEqual(await read({ ...data, deviceCounts: true }, filters, target), unavailable);
    assert.deepEqual(await read({ ...data, items: [{ ...item, deviceCount: 1 }] }, filters, target), unavailable);
    assert.deepEqual(await read({ ...data, devicePresence: "present" }, filters, target), unavailable);
    const presence = { ...filters, deviceCounts: true, devicePresence: "present" } as const;
    assert.deepEqual(await read(data, presence, target), unavailable);
  }
});

test("share reader requests reject a grant without a team filter", async () => {
  const filters = { ...general, siteId: target.siteId, grant: shareGrant };
  const item = { ...viewer, siteIds: [target.siteId] };
  const data = { ...page, ...filters, ...target, items: [item] };
  assert.deepEqual(await read(data, filters, target), unavailable);
});
