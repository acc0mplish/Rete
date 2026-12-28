import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, InventoryResult, ManagementSession, MemberScopeItem, MemberScopePage,
} from "../../src/components/management/contracts.ts";
import type { ShareReaderProps, ShareReaderRow } from "../../src/components/management/shareReaders.ts";

let vite: ViteDevServer;
let readers: typeof import("../../src/components/management/shareReaders.ts");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  readers = await vite.ssrLoadModule("/src/components/management/shareReaders.ts") as typeof readers;
});

after(async () => { await vite?.close(); });

const site = { id: " fixture site +& ", label: "합성 사업장" };
const otherSite = { ...site, id: "fixture-site-other" };
const team = { id: "fixture-team-a", label: "합성 팀" };
const otherTeam = { ...team, id: "fixture-team-b" };
const otherGrantId = "01234567-89ab-4cde-8fab-0123456789ac";
const session: ManagementSession = {
  organization: { id: "fixture-org", label: "합성 조직" },
  principal: { id: "fixture-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  teamBookSupported: true,
  scopeRevision: "fixture-revision",
  scope: { sites: [site, otherSite, { id: " ", label: "빈 ID" }], groups: [], os: [] },
  syncedAt: "2026-12-28T00:00:00.000Z",
};
const row: ShareReaderRow = {
  grantId: "01234567-89ab-4cde-8fab-0123456789ab",
  id: "fixture-device",
  siteId: site.id,
  generation: 2,
  teamId: team.id,
  teamLabel: team.label,
  expiresAt: "2026-12-29T00:00:00.000Z",
};
const query = {
  role: "viewer",
  member: null,
  siteId: site.id,
  device: row.id,
  generation: row.generation,
  team: team.id,
  grant: row.grantId,
} as const;
const viewer = {
  id: "fixture-viewer", label: "합성 조회자", role: "viewer",
  siteIds: [site.id], teamIds: [team.id],
} as const satisfies MemberScopeItem;
const page: MemberScopePage = {
  ...query,
  scopeRevision: session.scopeRevision,
  teams: [otherTeam, team],
  counts: { admin: 3, viewer: 1 },
  items: [viewer],
  nextCursor: null,
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const unexpected = () => assert.fail("unexpected inventory call or access error");

test("guard rejects unsupported sessions and invalid share rows before querying", async () => {
  const props: ShareReaderProps = {
    session, row, inventory: { listMemberScopes: async () => unexpected() }, onAccessError: unexpected,
  };
  assert.equal(readers.canReadShareViewers(props), true);

  const { teamBookSupported, ...unsupported } = session;
  assert.equal(teamBookSupported, true);
  const denied: [string, Partial<ShareReaderProps>][] = [
    ["missing method", { inventory: {} }],
    ["unsupported team book", { session: unsupported }],
    ["viewer", { session: { ...session, principal: { ...session.principal, role: "viewer" } } }],
    ["organization permission", { session: { ...session, permissions: { organization: false, clients: true } } }],
    ["clients permission", { session: { ...session, permissions: { organization: true, clients: false } } }],
  ];
  const invalidRows: [string, Partial<ShareReaderRow>][] = [
    ["empty grant", { grantId: "" }],
    ["malformed grant", { grantId: "fixture-grant" }],
    ["uppercase grant", { grantId: row.grantId.toUpperCase() }],
    ["padded grant", { grantId: ` ${row.grantId} ` }],
    ["wrong grant version", { grantId: row.grantId.replace("-4cde-", "-5cde-") }],
    ["wrong grant variant", { grantId: row.grantId.replace("-8fab-", "-7fab-") }],
    ["other site", { siteId: "fixture-unknown-site" }],
    ["trimmed site", { siteId: site.id.trim() }],
    ["blank site", { siteId: " " }],
    ["empty device", { id: "" }],
    ["malformed device", { id: "fixture/device" }],
    ["wildcard device", { id: "*" }],
    ["unassigned device", { id: "~" }],
    ["empty team", { teamId: "" }],
    ["malformed team", { teamId: "fixture/team" }],
    ["wildcard team", { teamId: "*" }],
    ["unassigned team", { teamId: "~" }],
    ["zero generation", { generation: 0 }],
    ["negative generation", { generation: -1 }],
    ["fractional generation", { generation: 1.5 }],
    ["unsafe generation", { generation: Number.MAX_SAFE_INTEGER + 1 }],
  ];
  for (const [label, change] of invalidRows) {
    denied.push([label, { row: { ...row, ...change } }]);
  }
  for (const [label, change] of denied) {
    const candidate = { ...props, ...change };
    assert.equal(readers.canReadShareViewers(candidate), false, label);
    assert.deepEqual(await readers.readShareViewers(candidate, [null], new AbortController().signal), unavailable, label);
  }
});

test("both pages query the selected grant, device, generation, exact site and team ID", async () => {
  const items = Array.from({ length: 21 }, (_, i) => ({ ...viewer, id: `fixture-viewer-${i + 1}` }));
  const first = {
    ...page, counts: { admin: 3, viewer: 21 }, coverage: { total: 26, otherSites: 2, unassigned: 3 },
    items: items.slice(0, 20), nextCursor: "fixture-cursor",
  };
  const second = { ...first, items: items.slice(20), nextCursor: null };
  const signal = new AbortController().signal;
  const calls: unknown[] = [];
  const props: ShareReaderProps = {
    session, row, onAccessError: unexpected,
    inventory: { listMemberScopes: async (request, options) => {
      calls.push(request);
      assert.equal(options.scopeRevision, session.scopeRevision);
      assert.equal(options.signal, signal);
      return { ok: true, data: request.cursor === null ? first : second };
    } },
  };

  assert.deepEqual(await readers.readShareViewers(props, [null], signal), { ok: true, data: first });
  assert.deepEqual(await readers.readShareViewers(props, [null, first.nextCursor], signal), { ok: true, data: second });
  assert.deepEqual(calls, [{ ...query, cursor: null }, { ...query, cursor: first.nextCursor }]);
});

test("view model accepts legacy responses and rejects invalid coverage from inventory", async () => {
  let data: MemberScopePage = page;
  const props: ShareReaderProps = {
    session, row, onAccessError: unexpected,
    inventory: { listMemberScopes: async () => ({ ok: true, data }) },
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await readers.readShareViewers(props, [null], signal), { ok: true, data: page });

  const coverage = { total: 6, otherSites: 2, unassigned: 3 };
  const invalidCoverage = [
    ["sum", { ...coverage, total: 7 }],
    ["extra key", { ...coverage, extra: 0 }],
    ["negative", { total: 6, otherSites: -1, unassigned: 6 }],
    ["fractional", { total: 6, otherSites: 2.5, unassigned: 2.5 }],
    ["unsafe integer", { total: 2 ** 53, otherSites: Number.MAX_SAFE_INTEGER, unassigned: 0 }],
  ] as const;
  for (const [label, value] of invalidCoverage) {
    data = { ...page, coverage: value };
    assert.deepEqual(await readers.readShareViewers(props, [null], signal), unavailable, label);
  }
});

test("first and subsequent pages reject missing or incorrect grant echoes", async () => {
  for (const cursors of [[null], [null, "fixture-cursor"]]) {
    const { grant, ...pageWithoutGrant } = {
      ...page,
      grant: row.grantId,
      counts: { ...page.counts, viewer: cursors.length === 1 ? 1 : 21 },
    };
    const mismatches = [
      ["missing grant", pageWithoutGrant],
      ["different grant for the same team", { ...pageWithoutGrant, grant: otherGrantId }],
      ["uppercase grant", { ...pageWithoutGrant, grant: grant.toUpperCase() }],
    ] as const;
    for (const [label, data] of mismatches) {
      const props: ShareReaderProps = {
        session, row, onAccessError: unexpected,
        inventory: { listMemberScopes: async () => ({ ok: true, data }) },
      };
      assert.deepEqual(await readers.readShareViewers(props, cursors, new AbortController().signal), unavailable, label);
    }
  }
});

test("rejects responses outside the selected team, site, generation, or viewer role", async () => {
  const mismatches: [string, Partial<MemberScopePage>][] = [
    ["team echo", { team: otherTeam.id }],
    ["same name with different ID", { teams: [otherTeam] }],
    ["same ID with different name", { teams: [otherTeam, { ...team, label: "다른 이름" }] }],
    ["team membership", { items: [{ ...viewer, teamIds: [otherTeam.id] }] }],
    ["site echo", { siteId: otherSite.id }],
    ["viewer site", { items: [{ ...viewer, siteIds: [otherSite.id] }] }],
    ["extra viewer site", { items: [{ ...viewer, siteIds: [site.id, otherSite.id] }] }],
    ["device echo", { device: "fixture-device-other" }],
    ["generation echo", { generation: row.generation - 1 }],
    ["scope revision", { scopeRevision: "fixture-stale-revision" }],
    ["administrator row", { items: [{ ...viewer, role: "admin", siteIds: null }] }],
  ];
  for (const [label, change] of mismatches) {
    const props: ShareReaderProps = {
      session, row, onAccessError: unexpected,
      inventory: { listMemberScopes: async () => ({ ok: true, data: { ...page, ...change } }) },
    };
    assert.deepEqual(await readers.readShareViewers(props, [null], new AbortController().signal), unavailable, label);
  }
});

test("forwards authorization errors and discards a success canceled while in flight", async () => {
  const errors: InventoryError[] = [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
    { status: 404, code: "not-found" },
    { status: 503, code: "unavailable" },
  ];
  const reported: InventoryError[] = [];
  for (const error of errors) {
    const reply = { ok: false, error } as const;
    const props: ShareReaderProps = {
      session, row, onAccessError: error => { reported.push(error); },
      inventory: { listMemberScopes: async () => reply },
    };
    const cursors = error.status === 404 ? [null, "fixture-cursor"] : [null];
    assert.deepEqual(await readers.readShareViewers(props, cursors, new AbortController().signal), reply);
  }
  assert.deepEqual(reported, errors.slice(0, 2));

  const controller = new AbortController();
  const pending = Promise.withResolvers<InventoryResult<MemberScopePage>>();
  const props: ShareReaderProps = {
    session, row, onAccessError: unexpected,
    inventory: { listMemberScopes: () => pending.promise },
  };
  const result = readers.readShareViewers(props, [null], controller.signal);
  controller.abort();
  pending.resolve({ ok: true, data: page });
  assert.deepEqual(await result, unavailable);
});

test("delayed follow-up authorization failures reach the session guard after cancellation", async () => {
  const errors: InventoryError[] = [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ];
  for (const error of errors) {
    const controller = new AbortController();
    const pending = Promise.withResolvers<InventoryResult<MemberScopePage>>();
    const reported: InventoryError[] = [];
    const result = readers.readShareViewers({
      session, row, onAccessError: accessError => { reported.push(accessError); },
      inventory: { listMemberScopes: () => pending.promise },
    }, [null, "fixture-cursor"], controller.signal);
    controller.abort();
    pending.resolve({ ok: false, error });
    assert.deepEqual(await result, { ok: false, error });
    assert.deepEqual(reported, [error]);
  }
});
