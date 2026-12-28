import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  GroupChangesPage, GroupRecoveriesPage, GroupRecoveriesQuery, InventoryError, InventoryResult,
} from "../../src/components/management/contracts.ts";
import type * as RecoveriesView from "../../src/components/management/GroupRecoveries.tsx";
import type * as HealthView from "../../src/components/management/GroupHealth.tsx";
import type * as ChangesView from "../../src/components/management/GroupChanges.tsx";

let vite: ViteDevServer | undefined;
let view: typeof RecoveriesView;
let health: typeof HealthView;
let changes: typeof ChangesView;
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupRecoveries.tsx") as typeof RecoveriesView;
  health = await vite.ssrLoadModule("/src/components/management/GroupHealth.tsx") as typeof HealthView;
  changes = await vite.ssrLoadModule("/src/components/management/GroupChanges.tsx") as typeof ChangesView;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});
after(async () => { await vite?.close(); });

const scope = { siteId: "서울 사업장", groupId: "a".repeat(64) };
const query: GroupRecoveriesQuery = { ...scope, phase: null, device: null };
const collectionQuery: GroupRecoveriesQuery = { ...query, includeCollection: true };
const scopeRevision = "revision";
const firstAt = "2026-12-28T00:00:00.001Z";
const confirmedAt = "2026-12-28T00:00:45.012Z";
const page: GroupRecoveriesPage = {
  ...query, scopeRevision, asOf: "2026-12-28T00:01:00.000Z", from: "2026-12-27T00:01:00.000Z",
  counts: { observing: 1, confirmed: 1 },
  items: [
    {
      id: "device-a", generation: 2, lastReportAt: firstAt,
      recovery: { phase: "observing", previousAt: "2026-12-27T23:56:00.000Z", firstAt, confirmedAt: null },
    },
    {
      id: "device-b", generation: 3, lastReportAt: confirmedAt,
      recovery: { phase: "confirmed", previousAt: "2026-12-27T23:56:00.000Z", firstAt, confirmedAt },
    },
  ],
};
const missing = { status: 404, code: "not-found" } as const;
const unexpected = () => assert.fail("unexpected callback");
const outagePage: GroupRecoveriesPage = {
  ...page, collectionOutage: { lastConfirmedAt: confirmedAt },
  counts: { observing: 0, confirmed: 0 }, items: [],
};

test("the recovery panel starts closed without reading", () => {
  const html = renderToStaticMarkup(createElement(view.GroupRecoveries, {
    inventory: { getGroupRecoveries: async () => assert.fail("initial render must not read") },
    scope, scopeRevision, onAccessError: unexpected, onScopeMissing: unexpected,
  }));
  assert.match(html, /data-testid="group-recovery-toggle" aria-expanded="false"/);
  assert.doesNotMatch(html, /group-recovery-phase|group-recovery-device|group-recovery-read|group-recovery-row/);
});

test("results show current evidence, counts, timestamps and a follow action per device", () => {
  const html = renderToStaticMarkup(createElement(view.GroupRecoveriesResults, { page, onFollow: unexpected }));
  assert.equal([...html.matchAll(/data-testid="group-recovery-row"/g)].length, 2);
  assert.equal([...html.matchAll(/data-testid="group-recovery-follow"/g)].length, 2);
  assert.equal([...html.matchAll(/두 번째 수신/g)].length, 1);
  for (const timestamp of [page.from, page.asOf, firstAt, confirmedAt]) {
    assert.ok(html.toLowerCase().includes(`datetime="${timestamp.toLowerCase()}"`));
  }
  assert.match(html, /등록 세대<\/dt><dd>3<\/dd>/);
  assert.match(html, /첫 수신 · 다음 보고 대기<\/dt><dd>1대/);
  assert.match(html, /연속 2회 수신<\/dt><dd>1대/);
  assert.match(html, /현재 2대 표시 · 최대 20대/);
  const empty = renderToStaticMarkup(createElement(view.GroupRecoveriesResults, {
    page: { ...page, counts: { observing: 0, confirmed: 0 }, items: [] }, onFollow: unexpected,
  }));
  assert.match(empty, /현재 0대 표시/);
  assert.match(empty, /조건에 맞는 기기가 없습니다/);
  assert.doesNotMatch(empty, /group-recovery-row/);
});

test("collection outage defers recovery judgment with a KST or unknown confirmation time", () => {
  for (const lastConfirmedAt of [confirmedAt, null]) {
    const html = renderToStaticMarkup(createElement(view.GroupRecoveriesResults, {
      page: { ...outagePage, collectionOutage: { lastConfirmedAt } }, onFollow: unexpected,
    }));
    assert.match(html, /data-testid="group-recovery-outage"/);
    assert.ok(html.includes(scope.siteId));
    assert.match(html, new RegExp(`datetime="${page.asOf}">[^<]*09:01:00[.,]000 KST`, "i"));
    assert.match(html, /수집 장애.*판단.*보류/s);
    assert.match(html, /수집 상태.*확인.*다시 조회/s);
    assert.doesNotMatch(html, /0대|조건에 맞는 기기가 없습니다|group-recovery-row|group-recovery-follow/);
    if (lastConfirmedAt === null) {
      assert.match(html, /미확인/);
      assert.ok(!html.includes(confirmedAt));
    } else {
      assert.match(html, new RegExp(`datetime="${confirmedAt}">[^<]*09:00:45[.,]012 KST`, "i"));
    }
  }
});

test("regular recovery results keep the evidence and explain the limits of two receipts", () => {
  const html = renderToStaticMarkup(createElement(view.GroupRecoveriesResults, {
    page: { ...page, collectionOutage: null }, onFollow: unexpected,
  }));
  assert.match(html, /현재 2대 표시/);
  assert.match(html, /연속 2회 수신은[^<]*원인 해소[^<]*장애 종료[^<]*증명하지 않습니다/);
  assert.doesNotMatch(html, /group-recovery-outage|수집 상태 정상|정상 수집 중/);
});

test("recovery read requires collection metadata exactly when requested", async () => {
  const noOutagePage = { ...page, collectionOutage: null };
  const cases = [
    { requested: collectionQuery, data: outagePage, accepted: true },
    { requested: collectionQuery, data: noOutagePage, accepted: true },
    { requested: collectionQuery, data: page, accepted: false },
    { requested: query, data: outagePage, accepted: false },
    { requested: query, data: noOutagePage, accepted: false },
    { requested: query, data: page, accepted: true },
  ];
  for (const { requested, data, accepted } of cases) {
    const result = { ok: true, data } as const;
    const published: InventoryResult<GroupRecoveriesPage>[] = [];
    let reads = 0;
    await view.readGroupRecoveries({
      getGroupRecoveries: async actual => {
        assert.deepEqual(actual, requested);
        reads++;
        return result;
      },
    }, requested, { scopeRevision, signal: new AbortController().signal }, unexpected,
    value => published.push(value), unexpected);
    assert.equal(reads, 1);
    assert.deepEqual(published, [accepted ? result : { ok: false, error: { status: 503, code: "unavailable" } }]);
  }
});

test("canceled recovery success cannot replace a newer result", async () => {
  const canceled = new AbortController();
  const reply = Promise.withResolvers<InventoryResult<GroupRecoveriesPage>>();
  const original = view.readGroupRecoveries({ getGroupRecoveries: () => reply.promise },
    query, { scopeRevision, signal: canceled.signal }, unexpected, unexpected, unexpected);
  canceled.abort();

  const selected = { ...query, device: "device-b" };
  const current = {
    ok: true,
    data: { ...page, ...selected, counts: { observing: 0, confirmed: 1 }, items: page.items.slice(1) },
  } as const;
  const published: InventoryResult<GroupRecoveriesPage>[] = [];
  await view.readGroupRecoveries({
    getGroupRecoveries: async actual => {
      assert.deepEqual(actual, selected);
      return current;
    },
  }, selected, { scopeRevision, signal: new AbortController().signal }, unexpected,
  result => published.push(result), unexpected);
  reply.resolve({ ok: true, data: page });
  await original;
  assert.deepEqual(published, [current]);
});

test("either panel's active 404 invalidates the shared parent while obsolete 404s preserve new results", async () => {
  for (const missingPanel of ["changes", "recoveries"] as const) {
    for (const replaceParent of [false, true]) {
      const changesController = new AbortController();
      const recoveriesController = new AbortController();
      const changesReply = Promise.withResolvers<InventoryResult<GroupChangesPage>>();
      const recoveriesReply = Promise.withResolvers<InventoryResult<GroupRecoveriesPage>>();
      type HealthState = Parameters<typeof health.invalidateGroupHealth>[0];
      const origin: HealthState = {
        kind: "settled",
        result: {
          ok: true,
          data: {
            ...scope, scopeRevision, asOf: page.asOf, total: 2, unassigned: 0,
            reports: { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 2 },
            versions: { below: 0, met: 0, unknown: 0, unconfigured: 2 },
          },
        },
      };
      const replacement = { ...origin };
      let parent: HealthState = origin;
      let invalidations = 0;
      const unmountPanels = () => {
        changesController.abort();
        recoveriesController.abort();
      };
      const onScopeMissing = (error: typeof missing) => {
        invalidations++;
        parent = health.invalidateGroupHealth(parent, origin, error);
        if (parent.kind === "settled" && !parent.result.ok) unmountPanels();
      };
      const changesRequest = changes.readGroupChanges({ getGroupChanges: () => changesReply.promise },
        { ...scope, field: null, device: null }, { scopeRevision, signal: changesController.signal },
        unexpected, unexpected, onScopeMissing);
      const recoveriesRequest = view.readGroupRecoveries({ getGroupRecoveries: () => recoveriesReply.promise },
        query, { scopeRevision, signal: recoveriesController.signal }, unexpected, unexpected, onScopeMissing);

      if (replaceParent) {
        parent = replacement;
        unmountPanels();
      }
      if (missingPanel === "changes") {
        changesReply.resolve({ ok: false, error: missing });
        await changesRequest;
        recoveriesReply.resolve({ ok: true, data: page });
        await recoveriesRequest;
      } else {
        recoveriesReply.resolve({ ok: false, error: missing });
        await recoveriesRequest;
        changesReply.resolve({
          ok: true, data: { ...scope, scopeRevision, asOf: page.asOf, field: null, device: null, hasMore: false, items: [] },
        });
        await changesRequest;
      }
      assert.equal(invalidations, replaceParent ? 0 : 1);
      if (replaceParent) {
        assert.equal(parent, replacement);
        assert.equal(health.invalidateGroupHealth(parent, origin, missing), replacement);
      } else {
        assert.deepEqual(parent, { kind: "settled", result: { ok: false, error: missing } });
      }
    }
  }
});

test("canceled recovery 401 and 403 still reach the originating session handler", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    for (const replaceSession of [false, true]) {
      const controller = new AbortController();
      const reply = Promise.withResolvers<InventoryResult<GroupRecoveriesPage>>();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (failure: InventoryError) => errors.push(failure) };
      const request = view.readGroupRecoveries({ getGroupRecoveries: () => reply.promise },
        query, { scopeRevision, signal: controller.signal },
        failure => reportSessionAccessError(current, origin, failure), unexpected, unexpected);
      controller.abort();
      if (replaceSession) current = { ...current, session: {} };
      reply.resolve({ ok: false, error });
      await request;
      assert.deepEqual(errors, replaceSession ? [] : [error]);
    }
  }
});

const impactQuery = { ...collectionQuery, includeImpact: true } as const satisfies GroupRecoveriesQuery;
const impactPage: GroupRecoveriesPage = {
  ...page, collectionOutage: null,
  impact: { total: 40, normal: 25, delayed: 1, longUnreported: 2, never: 3, suspended: 4, pending: 5 },
};
const deviceQuery = { ...collectionQuery, device: "device-b" };
const devicePage: GroupRecoveriesPage = {
  ...page, device: deviceQuery.device, collectionOutage: null,
  counts: { observing: 0, confirmed: 1 }, items: page.items.slice(1),
};

test("current reporting totals render separately from recovery counts and rows", () => {
  const html = renderToStaticMarkup(createElement(view.GroupRecoveriesResults, { page: impactPage, onFollow: unexpected }));
  const summary = html.match(/<dl\b[^>]*data-testid="group-recovery-impact"[^>]*>(.*?)<\/dl>/s)?.[1];
  assert.ok(summary);
  for (const [label, count] of [
    ["전체", 40], ["정상", 25], ["지연", 1], ["장기 미보고", 2], ["최초 미보고", 3], ["정지", 4], ["보류", 5],
  ] as const) {
    assert.ok(summary.includes(`<dt>${label}</dt><dd>${count}대</dd>`), label);
  }
  assert.match(html, /조회 시점 보고 현황[^<]*단계 필터와 무관/);
  assert.match(html, /첫 수신 조회 범위/);
  assert.match(html, /연속 2회 수신<\/dt><dd>1대/);
  assert.match(html, /현재 2대 표시 · 최대 20대/);
  assert.equal([...html.matchAll(/data-testid="group-recovery-row"/g)].length, 2);
});

test("legacy, device and blocked results omit current reporting totals", () => {
  for (const resultPage of [page, devicePage, { ...outagePage, impact: null }]) {
    const html = renderToStaticMarkup(createElement(view.GroupRecoveriesResults, { page: resultPage, onFollow: unexpected }));
    assert.doesNotMatch(html, /group-recovery-impact/);
  }
});

test("recovery read requires impact only for the opt-in and null only during an outage", async () => {
  const blocked = { ...outagePage, impact: null };
  const cases = [
    { requested: impactQuery, data: impactPage, accepted: true },
    { requested: impactQuery, data: blocked, accepted: true },
    { requested: impactQuery, data: outagePage, accepted: false },
    { requested: impactQuery, data: { ...page, collectionOutage: null }, accepted: false },
    { requested: impactQuery, data: { ...impactPage, impact: undefined }, accepted: false },
    { requested: impactQuery, data: { ...impactPage, impact: null }, accepted: false },
    { requested: impactQuery, data: { ...outagePage, impact: impactPage.impact }, accepted: false },
    { requested: collectionQuery, data: impactPage, accepted: false },
    { requested: deviceQuery, data: devicePage, accepted: true },
    { requested: deviceQuery, data: { ...devicePage, impact: impactPage.impact }, accepted: false },
  ];
  for (const { requested, data, accepted } of cases) {
    const result = { ok: true, data } as const;
    const published: InventoryResult<GroupRecoveriesPage>[] = [];
    await view.readGroupRecoveries({
      getGroupRecoveries: async actual => {
        assert.deepEqual(actual, requested);
        return result;
      },
    }, requested, { scopeRevision, signal: new AbortController().signal }, unexpected,
    value => published.push(value), unexpected);
    assert.deepEqual(published, [accepted ? result : { ok: false, error: { status: 503, code: "unavailable" } }]);
  }
});
