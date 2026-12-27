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
