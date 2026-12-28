import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DeviceRecord, ManagementSession, TeamBookPage } from "../../src/components/management/contracts.ts";

let vite: ViteDevServer;
let view: typeof import("../../src/components/management/TeamBook.tsx");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/TeamBook.tsx") as typeof view;
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-28T00:00:00.000Z";
const site = { id: "synthetic-site", label: "합성 사업장" };
const admin: ManagementSession = {
  organization: { id: "synthetic-org", label: "합성 조직" },
  principal: { id: "synthetic-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  teamBookSupported: true,
  scopeRevision: "synthetic-revision",
  syncedAt: asOf,
  scope: { sites: [site, { id: "other-site", label: "다른 사업장" }], groups: [], os: [] },
};
const viewer: ManagementSession = { ...admin, principal: { ...admin.principal, id: "synthetic-viewer", role: "viewer" } };
const id = "synthetic-device";
const device = {
  id, site, reportControl: { id, generation: 2 }, editVersion: "a".repeat(64),
} as DeviceRecord;
const detail = { kind: "ready", refreshing: false, data: device } as const;
const row = {
  grantId: "01234567-1234-4123-8123-0123456789ab", teamId: "synthetic-team", teamLabel: "합성 팀",
  id, siteId: site.id, generation: 2, expiresAt: "2026-12-28T00:01:00.000Z",
};
const page: TeamBookPage = { asOf, scopeRevision: admin.scopeRevision, revision: null, teams: [], items: [row] };

function render(overrides: Partial<ComponentProps<typeof view.TeamBook>> = {}) {
  return renderToStaticMarkup(createElement(view.TeamBook, {
    id: null,
    checking: false,
    session: admin,
    inventory: { teamBook: async () => assert.fail("collapsed address book must not fetch") },
    onAccessError: () => assert.fail("collapsed address book must not report access errors"),
    ...overrides,
  }));
}

test("eligible list and admin detail render a collapsed, idle toggle in SSR", () => {
  for (const html of [render(), render({ session: viewer }), render({ id, detail })]) {
    assert.match(html, /data-testid="team-book-toggle"[^>]*aria-expanded="false"/);
    assert.doesNotMatch(html, /team-book-(search|summary|team|share|row|revoke|confirm)/);
  }
});

test("unsupported sessions and unverified detail targets hide the toggle", () => {
  for (const overrides of [
    { inventory: {} },
    { checking: true },
    { session: { ...admin, teamBookSupported: undefined } },
    { session: { ...admin, permissions: { ...admin.permissions, clients: false } } },
    { session: viewer, id, detail },
    { id, detail: { ...detail, refreshing: true } },
    { id: "different-device", detail },
    { id, detail: { ...detail, data: { ...device, editVersion: "A".repeat(64) } } },
    { id, detail: { ...detail, data: { ...device, enrollment: { generation: 1, events: [] } } } },
    { id, detail: { ...detail, data: { ...device, reportControl: undefined } } },
    { id, detail: { ...detail, data: { ...device, site: { id: "excluded-site", label: "범위 밖 사업장" } } } },
  ]) assert.equal(render(overrides), "");
});

test("list filters out-of-scope sites and detail matches the full target across teams", () => {
  const target = view.teamBookTarget(id, detail, admin);
  assert.ok(target);
  const secondTeam = { ...row, teamId: "second-team" };
  const otherSite = { ...row, siteId: "other-site" };
  const olderGeneration = { ...row, generation: 1 };
  const otherDevice = { ...row, id: "other-device" };
  const outsideScope = { ...row, siteId: "excluded-site" };
  const mixed = {
    ...page,
    items: [row, secondTeam, otherSite, olderGeneration, otherDevice, outsideScope].map((item, index) =>
      ({ ...item, grantId: row.grantId.slice(0, -1) + index })),
  };
  assert.deepEqual(view.teamBookRows(mixed, viewer, null), mixed.items.slice(0, 5));
  assert.deepEqual(view.teamBookRows(mixed, admin, target), mixed.items.slice(0, 2));
});

test("earliest expiry is anchored to request start, including time spent waiting for the response", () => {
  const startedAt = 123;
  const later = { ...row, expiresAt: "2026-12-28T00:05:00.000Z" };
  assert.equal(view.teamBookDeadline({ ...page, items: [later, row] }, startedAt), 60_123);
  assert.equal(view.teamBookDeadline({ ...page, items: [] }, startedAt), Infinity);
  assert.equal(view.teamBookDeadline({ ...page, items: [{ ...row, expiresAt: asOf }] }, startedAt), startedAt);
});

test("a row excluded from search results still expires the full snapshot", () => {
  const visible = { ...row, id: "visible-device", expiresAt: "2026-12-28T00:05:00.000Z" };
  const hidden = { ...row, id: "hidden-device" };
  const snapshot = { ...page, items: [visible, hidden] };
  const rows = view.teamBookRows(snapshot, viewer, null);
  assert.deepEqual(rows.filter(item => item.id.includes("visible")), [visible]);
  assert.equal(view.teamBookDeadline(snapshot, 123), 60_123);
});
