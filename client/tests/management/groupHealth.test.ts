import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  GroupHealth, GroupHealthQuery, InventoryError, InventoryResult, ManagementSession,
} from "../../src/components/management/contracts.ts";
import type * as HealthView from "../../src/components/management/GroupHealth.tsx";

let vite: ViteDevServer | undefined;
let view: typeof HealthView;
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupHealth.tsx") as typeof HealthView;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});
after(async () => { await vite?.close(); });

const summary: GroupHealth = {
  scopeRevision: "revision",
  asOf: "2026-12-28T00:00:00.000Z",
  siteId: "site-a",
  groupId: null,
  total: 28,
  unassigned: 8,
  reports: { suspended: 1, outage: 2, pending: 3, never: 4, delayed: 5, longUnreported: 6, normal: 7 },
  versions: { below: 1, met: 2, unknown: 3, unconfigured: 1 },
};
const groupId = "a".repeat(64);
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: summary.scopeRevision,
  syncedAt: summary.asOf,
  scope: {
    sites: [{ id: summary.siteId, label: "서울" }],
    groups: [{ id: groupId, siteId: summary.siteId, label: "지원" }],
    os: [],
  },
};
const unexpectedAccessError = (error: InventoryError) => assert.fail(JSON.stringify(error));

test("only supported organization administrators can select a site before reading", () => {
  const inventory = { getGroupHealth: async () => assert.fail("initial render must not read") };
  for (const props of [
    { inventory: {}, session },
    { inventory, session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { inventory, session: { ...session, permissions: { ...session.permissions, organization: false } } },
  ]) {
    assert.equal(renderToStaticMarkup(createElement(view.GroupHealth, {
      ...props, onAccessError: unexpectedAccessError,
    })), "");
  }
  const html = renderToStaticMarkup(createElement(view.GroupHealth, {
    inventory, session, onAccessError: unexpectedAccessError,
  }));
  assert.match(html, /data-testid="group-health-site"[^>]*>.*<option value="" selected="">사업장 선택/);
  assert.match(html, /<option value="site-a">서울/);
  assert.match(html, /data-testid="group-health-group" disabled=""/);
  assert.match(html, /data-testid="group-health-read" disabled=""/);
  assert.doesNotMatch(html, /지원|group-health-result|group-health-browse/);
});

test("results render asOf, all counts and the permitted list action", () => {
  const html = renderToStaticMarkup(createElement(view.GroupHealthResults, {
    summary, onBrowseClients: () => assert.fail("render must not browse"),
  }));
  assert.match(html, /data-testid="group-health-result"/);
  assert.match(html, /datetime="2026-12-28T00:00:00\.000Z"/i);
  assert.deepEqual([...html.matchAll(/<dd>(\d+)<\/dd>/g)].map(match => Number(match[1])),
    [28, 8, 1, 2, 3, 4, 5, 6, 7, 1, 2, 3, 1]);
  assert.match(html, /정상 보고 기기의 버전 목표/);
  assert.match(html, /data-testid="group-health-browse"/);
  assert.match(html, /기기 목록의 상태별 집계는 조회 시점과 집계 기준에 따라 다를 수 있습니다/);
  assert.doesNotMatch(html, /group-features-toggle/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(view.GroupHealthResults, { summary })),
    /group-health-browse|group-features-toggle/);
});

test("feature and raw report counts render with actions only for positive counts and permitted browsing", () => {
  const statuses = {
    available: 1, "not-included": 0, "policy-blocked": 2, "permission-required": 0,
    "not-applicable": 0, unknown: 25,
  };
  const featureCounts = {
    terminal: statuses,
    "clipboard.text-image": statuses,
    "core.host": { ...statuses, "not-applicable": 1, unknown: 24 },
  };
  const reportStates = { normal: 7, delayed: 5, "long-unreported": 6, "never-reported": 10, pending: 0 };
  const enriched = { ...summary, groupId, featureCounts, reportStates };
  const html = renderToStaticMarkup(createElement(view.GroupHealthResults, {
    summary: enriched, onBrowseClients: () => assert.fail("render must not browse"),
  }));
  assert.match(html, /<details class="group-features"><summary data-testid="group-features-toggle"/);
  assert.match(html, /마지막 보고 기준.*미확인.*접속 권한/);
  assert.match(html, /정지.*사업장 보고 장애/);
  const rendered = [...html.matchAll(/<(button|span) [^>]*data-testid="(group-(?:feature|report)-[^"]+)"[^>]*>(\d+)<\/\1>/g)]
    .map(([, tag, id, value]) => [id, Number(value), tag]);
  const expected = [
    ...Object.entries(featureCounts).flatMap(([feature, counts]) =>
      Object.entries(counts).map(([status, count]) => [`group-feature-${feature}-${status}`, count] as const)),
    ...Object.entries(reportStates).map(([status, count]) => [`group-report-${status}`, count] as const),
  ].map(([id, count]) => [id, count, count > 0 ? "button" : "span"]);
  assert.deepEqual(rendered.sort(), expected.sort());
  assert.match(html, /<button[^>]*data-testid="group-feature-terminal-policy-blocked"[^>]*>2<\/button>/);
  assert.match(html, /<span data-testid="group-feature-clipboard\.text-image-not-applicable">0<\/span>/);
  assert.match(html, /<button[^>]*data-testid="group-report-never-reported"[^>]*>10<\/button>/);
  assert.match(html, /<span data-testid="group-report-pending">0<\/span>/);
  const readOnly = renderToStaticMarkup(createElement(view.GroupHealthResults, { summary: enriched }));
  assert.doesNotMatch(readOnly, /<button/);
  assert.match(readOnly, /<span data-testid="group-report-never-reported">10<\/span>/);
});

test("A-to-B-to-A and same-query retries publish only the latest reply", async () => {
  const published: InventoryResult<GroupHealth>[] = [];
  const queries = [
    { siteId: summary.siteId, groupId },
    { siteId: "site-b", groupId: null },
    { siteId: summary.siteId, groupId },
    { siteId: summary.siteId, groupId },
  ];
  let previous: AbortController | undefined;
  const requests = queries.map(query => {
    previous?.abort();
    const controller = new AbortController();
    previous = controller;
    const reply = Promise.withResolvers<InventoryResult<GroupHealth>>();
    const request = view.readGroupHealth({
      getGroupHealth(selected: GroupHealthQuery, options) {
        assert.deepEqual(selected, query);
        assert.deepEqual(options, { scopeRevision: session.scopeRevision, signal: controller.signal });
        return reply.promise;
      },
    }, query, { scopeRevision: session.scopeRevision, signal: controller.signal }, unexpectedAccessError,
    result => published.push(result));
    return { controller, reply, request };
  });

  const latest = { ok: true, data: { ...summary, groupId, unassigned: 0 } } as const;
  requests[3].reply.resolve(latest);
  requests[2].reply.resolve({ ok: true, data: { ...latest.data, asOf: "2026-12-27T23:59:59.000Z" } });
  requests[1].reply.resolve({ ok: false, error: { status: 404, code: "not-found" } });
  requests[0].reply.resolve(latest);
  await Promise.all(requests.map(({ request }) => request));
  assert.deepEqual(published, [latest]);
});

test("late 401 and 403 reach only the session that made the request", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    for (const replaced of [false, true]) {
      const controller = new AbortController();
      const reply = Promise.withResolvers<InventoryResult<GroupHealth>>();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (error: InventoryError) => errors.push(error) };
      const request = view.readGroupHealth({ getGroupHealth: () => reply.promise },
        { siteId: summary.siteId, groupId: null }, { scopeRevision: session.scopeRevision, signal: controller.signal },
        failure => reportSessionAccessError(current, origin, failure),
        () => assert.fail("aborted request must not publish"));
      controller.abort();
      if (replaced) current = { ...current, session: {} };
      reply.resolve({ ok: false, error });
      await request;
      assert.deepEqual(errors, replaced ? [] : [error]);
    }
  }
});
