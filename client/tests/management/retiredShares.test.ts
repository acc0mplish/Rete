import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, ManagementSession, RetiredInstallation, TeamBookAuditItem, TeamBookAuditPage,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer | undefined;
let readRetiredShares: typeof import("../../src/components/management/retiredShares.ts").readRetiredShares;
let RetiredShareAudit: typeof import("../../src/components/management/RetiredShareAudit.tsx").RetiredShareAudit;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ readRetiredShares } = await vite.ssrLoadModule("/src/components/management/retiredShares.ts"));
  ({ RetiredShareAudit } = await vite.ssrLoadModule("/src/components/management/RetiredShareAudit.tsx"));
});
after(async () => { await vite?.close(); });

const row: RetiredInstallation = {
  id: "fixture-device", generation: 2, siteId: "  이전 사업장 + R&D  ",
  retiredAt: "2026-12-27T01:00:00Z", events: [],
};
const session: ManagementSession = {
  organization: { id: "fixture-org", label: "합성 조직" },
  principal: { id: "fixture-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "fixture-revision",
  syncedAt: row.retiredAt,
  scope: {
    sites: [{ id: row.siteId, label: "이전 사업장" }, { id: "other-site", label: "다른 사업장" }],
    groups: [], os: [],
  },
};
const viewer: ManagementSession = { ...session, principal: { ...session.principal, role: "viewer" } };
const noOrganization: ManagementSession = {
  ...session, permissions: { ...session.permissions, organization: false },
};
const unexpected = () => assert.fail("unexpected request or access error");
const props: Parameters<typeof readRetiredShares>[0] = {
  row, session, inventory: { listTeamBookAudit: async () => unexpected() }, onAccessError: unexpected,
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const conditions = { device: row.id, generation: row.generation, site: row.siteId, team: null, action: null };
const share: TeamBookAuditItem = {
  id: row.id, generation: row.generation, siteId: row.siteId, teamId: "fixture-team",
  grantId: "00000000-0000-4000-8000-000000000001", action: "share", actor: "self",
  recordedAt: "2026-12-27T00:00:00Z", expiresAt: "2026-12-27T00:55:00Z",
};
const page: TeamBookAuditPage = {
  ...conditions, scopeRevision: session.scopeRevision, total: 2, nextCursor: null,
  items: [{ ...share, action: "revoke", recordedAt: "2026-12-27T00:30:00Z" }, share],
};

async function readPage(data: TeamBookAuditPage) {
  const signal = new AbortController().signal;
  let calls = 0;
  const result = await readRetiredShares({
    ...props,
    inventory: { listTeamBookAudit: async (query, request) => {
      assert.equal(++calls, 1);
      assert.deepEqual(query, { ...conditions, cursor: null });
      assert.deepEqual(request, { scopeRevision: session.scopeRevision, signal });
      return { ok: true, data };
    } },
  }, signal);
  assert.equal(calls, 1);
  return result;
}

test("retired audit fixes the first-page query and accepts explicit shares and revocations", async () => {
  assert.deepEqual(await readPage(page), { ok: true, data: page });
});

test("retired audit rejects mismatched rows and forged response conditions", async () => {
  for (const patch of [{ id: "other-device" }, { generation: 3 }, { siteId: "other-site" }]) {
    assert.deepEqual(await readPage({ ...page, items: [page.items[0], { ...share, ...patch }] }), unavailable);
  }
  for (const patch of [
    { device: "other-device" }, { generation: 3 }, { site: "other-site" },
    { team: share.teamId }, { action: "share" }, { scopeRevision: "old-revision" },
  ] as const) {
    assert.deepEqual(await readPage({ ...page, ...patch }), unavailable);
  }
});

test("retired audit rejects unauthorized, unsupported, canceled or invalid requests before I/O", async () => {
  const signal = new AbortController().signal;
  for (const overrides of [
    { session: viewer }, { session: noOrganization }, { inventory: {} },
    { row: { ...row, id: "" } }, { row: { ...row, id: "invalid device" } },
    { row: { ...row, siteId: "" } }, { row: { ...row, siteId: row.siteId.trim() } },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(generation => ({ row: { ...row, generation } })),
  ]) {
    assert.deepEqual(await readRetiredShares({ ...props, ...overrides }, signal), unavailable);
  }
  assert.deepEqual(await readRetiredShares(props, AbortSignal.abort()), unavailable);
});

test("retired audit forwards 401 and 403 to the access-error handler", async () => {
  const errors: InventoryError[] = [
    { status: 401, code: "unauthenticated" }, { status: 403, code: "forbidden" },
  ];
  const forwarded: InventoryError[] = [];
  for (const error of errors) {
    const failure = { ok: false, error } as const;
    const result = await readRetiredShares({
      ...props,
      inventory: { listTeamBookAudit: async () => failure },
      onAccessError: error => { forwarded.push(error); },
    }, new AbortController().signal);
    assert.deepEqual(result, failure);
  }
  assert.deepEqual(forwarded, errors);
});

test("retired share audit SSR starts collapsed and hides the control from viewers", () => {
  const render = (currentSession: ManagementSession) =>
    renderToStaticMarkup(createElement(RetiredShareAudit, { ...props, session: currentSession }));
  const html = render(session);
  assert.match(html, /<button\b(?=[^>]*data-testid="retired-share-toggle")(?=[^>]*aria-expanded="false")(?=[^>]*aria-controls="[^"]+")[^>]*>/);
  assert.doesNotMatch(html, /data-testid="(?:retired-share-panel|team-audit-row)"/);
  assert.equal(render(viewer), "");
  assert.equal(render(noOrganization), "");
});
