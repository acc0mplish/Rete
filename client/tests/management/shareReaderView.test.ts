import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  ManagementSession, MemberScopePage, TeamBookPage,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer | undefined;
let readers: typeof import("../../src/components/management/ShareReaders.tsx");
let list: typeof import("../../src/components/management/ShareReaderList.tsx");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  readers = await vite.ssrLoadModule("/src/components/management/ShareReaders.tsx") as typeof readers;
  list = await vite.ssrLoadModule("/src/components/management/ShareReaderList.tsx") as typeof list;
});

after(async () => { await vite?.close(); });

const session: ManagementSession = {
  organization: { id: "synthetic-org", label: "합성 조직" },
  principal: { id: "synthetic-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  teamBookSupported: true,
  scopeRevision: "synthetic-revision",
  syncedAt: "2026-12-28T00:00:00.000Z",
  scope: { sites: [{ id: "synthetic-site", label: "합성 사업장" }], groups: [], os: [] },
};

const row: TeamBookPage["items"][number] = {
  id: "synthetic-device",
  generation: 4,
  siteId: "synthetic-site",
  teamId: "synthetic-team",
  teamLabel: "합성 팀",
  grantId: "00000000-0000-4000-8000-000000000001",
  expiresAt: "2026-12-28T00:30:00.000Z",
};

const unexpected = () => assert.fail("unexpected request or callback");

function renderReaders(overrides: Partial<ComponentProps<typeof readers.ShareReaders>> = {}) {
  return renderToStaticMarkup(createElement(readers.ShareReaders, {
    session,
    row,
    inventory: { listMemberScopes: async () => unexpected() },
    onAccessError: unexpected,
    open: false,
    onToggle: unexpected,
    isCurrent: () => true,
    onInvalid: unexpected,
    ...overrides,
  }));
}

test("closed share readers make no request and render a non-submit disclosure button", () => {
  const html = renderReaders();
  const toggle = html.match(/<button\b[^>]*data-testid="share-readers-toggle"[^>]*>/);
  assert.ok(toggle);
  assert.match(toggle[0], /\btype="button"/);
  assert.match(toggle[0], /\baria-expanded="false"/);
  assert.match(toggle[0], /\baria-controls="[^"]+"/);
  assert.doesNotMatch(html, /data-testid="share-reader-row"|data-testid="share-readers-(prev|next|retry)"/);
});

test("share readers are hidden without administrator access to the shared device's site", () => {
  const denied: ManagementSession[] = [
    { ...session, principal: { ...session.principal, role: "viewer" } },
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, permissions: { ...session.permissions, clients: false } },
    { ...session, scope: { ...session.scope, sites: [] } },
  ];
  for (const deniedSession of denied) {
    assert.equal(renderReaders({ session: deniedSession, open: true }), "");
  }
});

test("invalid grant IDs hide the share reader disclosure and panel", () => {
  for (const grantId of ["", "synthetic-grant", "00000000-0000-1000-8000-000000000001"]) {
    for (const open of [false, true]) {
      assert.equal(renderReaders({ row: { ...row, grantId }, open }), "", grantId);
    }
  }
});

const emptyPage: MemberScopePage = {
  role: "viewer",
  member: null,
  siteId: row.siteId,
  team: row.teamId,
  device: row.id,
  generation: row.generation,
  grant: row.grantId,
  scopeRevision: session.scopeRevision,
  teams: [{ id: row.teamId, label: row.teamLabel }],
  counts: { viewer: 0, admin: 987654 },
  items: [],
  nextCursor: null,
};

test("empty share reader page reports zero viewers without showing the administrator count", () => {
  const html = renderToStaticMarkup(createElement(list.ShareReaderList, { page: emptyPage, number: 1 }));
  assert.match(html.replace(/<[^>]+>/g, ""), /0\s*(?:명|건)/);
  assert.match(html, /조회자가 없습니다/);
  assert.doesNotMatch(html, /data-testid="share-reader-row"|data-testid="share-readers-coverage"|987654|987,654/);
});

test("share reader coverage reports team totals on both pages", () => {
  const items = Array.from({ length: 21 }, (_, index) => ({
    id: `synthetic-reader-${index + 1}`,
    label: `합성 조회자 ${index + 1}`,
    role: "viewer" as const,
    siteIds: [row.siteId],
    teamIds: [row.teamId],
  }));
  const page: MemberScopePage = {
    ...emptyPage,
    counts: { ...emptyPage.counts, viewer: items.length },
    coverage: { total: 26, otherSites: 3, unassigned: 2 },
    items: items.slice(0, 20),
    nextCursor: "synthetic-next",
  };
  const pages = [page, { ...page, items: items.slice(20), nextCursor: null }];
  for (const [index, currentPage] of pages.entries()) {
    const number = index + 1;
    const html = renderToStaticMarkup(createElement(list.ShareReaderList, { page: currentPage, number }));
    const visibleText = html.replace(/<[^>]+>/g, "");
    assert.match(html, /data-testid="share-readers-coverage"/);
    assert.match(visibleText, /팀 조회자 전체 26명 · 해당 사업장 21명 · 다른 사업장만 3명 · 사업장 미배정 2명/);
    assert.match(visibleText, new RegExp(`조회자 21명 · ${number}페이지`));
    assert.equal((html.match(/data-testid="share-reader-row"/g) ?? []).length, number === 1 ? 20 : 1);
    assert.doesNotMatch(html, /987654|987,654/);
  }
});

test("share reader row displays the full escaped name and internal ID in BDI", () => {
  const name = "합성조회자".repeat(60);
  const id = "synthetic-reader";
  const page: MemberScopePage = {
    ...emptyPage,
    teams: [...(emptyPage.teams ?? []), { id: "unrelated-team-id", label: "unrelated-team-label" }],
    counts: { ...emptyPage.counts, viewer: 1 },
    items: [{
      id,
      label: `${name} <external>`,
      role: "viewer",
      siteIds: [row.siteId, "unrelated-site-id"],
      teamIds: [row.teamId, "unrelated-team-id"],
    }],
  };
  const html = renderToStaticMarkup(createElement(list.ShareReaderList, { page, number: 2 }));
  assert.equal((html.match(/data-testid="share-reader-row"/g) ?? []).length, 1);
  assert.match(html.replace(/<[^>]+>/g, ""), /1\s*명.*2\s*페이지/);
  assert.match(html, new RegExp(`<bdi\\b[^>]*>${name} &lt;external&gt;</bdi>`));
  assert.match(html, /<bdi\b[^>]*>synthetic-reader<\/bdi>/);
  assert.doesNotMatch(html, /<external>|unrelated-team|unrelated-site|987654|987,654/);
});
