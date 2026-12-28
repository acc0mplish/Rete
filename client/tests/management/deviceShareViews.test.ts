import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  ManagementSession, TeamBookAuditItem, TeamBookAuditPage, TeamBookAuditQuery,
} from "../../src/components/management/contracts.ts";
import type { DeviceShareFilter } from "../../src/components/management/deviceShares.ts";

let vite: ViteDevServer | undefined;
let DeviceShareFilters: typeof import("../../src/components/management/DeviceShareFilters.tsx").DeviceShareFilters;
let audit: typeof import("../../src/components/management/TeamBookAudit.tsx");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceShareFilters } = await vite.ssrLoadModule("/src/components/management/DeviceShareFilters.tsx"));
  audit = await vite.ssrLoadModule("/src/components/management/TeamBookAudit.tsx") as typeof audit;
});

after(async () => { await vite?.close(); });

const unexpected = () => assert.fail("unexpected request or callback");

function renderFilters(value: DeviceShareFilter, matched: number) {
  return renderToStaticMarkup(createElement(DeviceShareFilters, {
    value, onChange: unexpected, total: 12, expiring: 7, matched,
  }));
}

test("SSR reflects controlled share filters and reports snapshot counts and no matches", () => {
  const html = renderFilters({ query: "synthetic <team>", soon: true }, 0);
  assert.match(html, /class="[^"]*\brm-device-shares\b/);
  assert.match(html, /<input\b(?=[^>]*data-testid="device-share-query")(?=[^>]*value="synthetic &lt;team&gt;")[^>]*>/);
  assert.match(html, /<input\b(?=[^>]*data-testid="device-share-soon")(?=[^>]*\bchecked="")[^>]*>/);
  assert.match(html, /<button\b(?=[^>]*data-testid="device-share-reset")(?=[^>]*type="button")[^>]*>/);
  const summary = html.match(/<([a-z]+)\b[^>]*data-testid="device-share-summary"[^>]*>(.*?)<\/\1>/s);
  assert.ok(summary);
  const counts = summary[2].replace(/<[^>]+>/g, "");
  assert.match(counts, /전체\s*12\s*건/);
  assert.match(counts, /15분\s*내\s*만료\s*7\s*건/);
  assert.match(counts, /일치\s*0\s*건/);
  assert.match(html, /조회 시점/);
  assert.match(html, /없습니다/);

  const cleared = renderFilters({ query: "", soon: false }, 12);
  assert.doesNotMatch(cleared, /<input\b[^>]*\bchecked=""/);
  assert.doesNotMatch(cleared, /없습니다/);
});

const fixedDevice = { id: "synthetic-device", generation: 4 };
const session: ManagementSession = {
  organization: { id: "synthetic-org", label: "합성 조직" },
  principal: { id: "synthetic-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  teamBookSupported: true,
  scopeRevision: "synthetic-revision",
  syncedAt: "2026-12-28T00:00:00.000Z",
  scope: { sites: [{ id: "synthetic-site", label: "합성 사업장" }], groups: [], os: [] },
};
const props = {
  session,
  inventory: { listTeamBookAudit: async () => unexpected() },
  onAccessError: unexpected,
};

test("fixed and organization audit panels start collapsed and respect access checks", () => {
  for (const target of [undefined, fixedDevice]) {
    const auditProps = { ...props, fixedDevice: target };
    const render = (overrides: Partial<typeof auditProps> = {}) =>
      renderToStaticMarkup(createElement(audit.TeamBookAudit, { ...auditProps, ...overrides }));

    assert.match(render(), /<button\b(?=[^>]*data-testid="team-audit-toggle")(?=[^>]*aria-expanded="false")[^>]*>/);
    assert.doesNotMatch(render(), /data-testid="team-audit-(device|team|action|row)"/);
    for (const denied of [
      { ...session, principal: { ...session.principal, role: "viewer" as const } },
      { ...session, permissions: { ...session.permissions, organization: false } },
    ]) assert.equal(render({ session: denied }), "");
  }
});

const item: TeamBookAuditItem = {
  id: fixedDevice.id,
  generation: fixedDevice.generation - 1,
  siteId: "synthetic-site",
  teamId: "synthetic-team",
  grantId: "00000000-0000-4000-8000-000000000001",
  action: "revoke",
  actor: "self",
  recordedAt: session.syncedAt,
  expiresAt: "2026-12-28T00:30:00.000Z",
};

test("fixed-device audit accepts past generations and rejects rows for a different device", async () => {
  const signal = new AbortController().signal;
  const conditions = { device: fixedDevice.id, team: item.teamId, action: item.action };
  const cursor = "synthetic.cursor";
  for (const cursors of [[null], [null, cursor]]) {
    for (const id of [fixedDevice.id, "synthetic-other-device"]) {
      const queries: TeamBookAuditQuery[] = [];
      const page: TeamBookAuditPage = {
        ...conditions,
        scopeRevision: session.scopeRevision,
        total: cursors.length === 1 ? 1 : 21,
        items: [{ ...item, id }],
        nextCursor: null,
      };
      const auditProps = {
        ...props,
        fixedDevice,
        inventory: { listTeamBookAudit: async (query: TeamBookAuditQuery) => {
          queries.push(query);
          return { ok: true as const, data: page };
        } },
      };
      const draft = { ...conditions, device: cursors.length === 1 ? null : "synthetic-other-device" };
      const result = await audit.readTeamBookAudit(auditProps, draft, cursors, signal);
      assert.deepEqual(queries, [{ ...conditions, cursor: cursors.at(-1) }]);
      assert.deepEqual(result, id === fixedDevice.id
        ? { ok: true, data: page }
        : { ok: false, error: { status: 503, code: "unavailable" } });
    }
  }
});

test("fixed-device audit rows distinguish past and current generations", () => {
  const render = (generation: number) => renderToStaticMarkup(createElement(audit.TeamBookAuditRow, {
    item: { ...item, generation }, currentGeneration: fixedDevice.generation,
  }));
  assert.match(render(item.generation), /세대 3\s*· 다른 세대/);
  assert.match(render(fixedDevice.generation), /세대 4\s*· 현재 세대/);
});

test("organization audit retains an unscoped device query and ordinary generation display", async () => {
  const conditions = { device: null, team: null, action: null };
  const page: TeamBookAuditPage = {
    ...conditions, scopeRevision: session.scopeRevision, total: 1, items: [item], nextCursor: null,
  };
  const result = await audit.readTeamBookAudit({
    ...props,
    inventory: { listTeamBookAudit: async query => {
      assert.deepEqual(query, { ...conditions, cursor: null });
      return { ok: true, data: page };
    } },
  }, conditions, [null], new AbortController().signal);
  assert.deepEqual(result, { ok: true, data: page });
  const row = renderToStaticMarkup(createElement(audit.TeamBookAuditRow, { item }));
  assert.match(row, /세대 3/);
  assert.doesNotMatch(row, /현재 세대|다른 세대/);
});
