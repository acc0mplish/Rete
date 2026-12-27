import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  GroupChangesPage, GroupChangesQuery, InventoryError, InventoryResult,
} from "../../src/components/management/contracts.ts";
import type * as ChangesView from "../../src/components/management/GroupChanges.tsx";

let vite: ViteDevServer | undefined;
let view: typeof ChangesView;
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupChanges.tsx") as typeof ChangesView;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});
after(async () => { await vite?.close(); });

const query: GroupChangesQuery = { siteId: "site-a", groupId: null, field: null, device: null };
const scopeRevision = "revision";
const item = {
  id: "device-a", generation: 2, actorId: "actor-a", receivedAt: "2026-12-28T00:00:00.000Z",
  fields: ["alias", "group", "owner", "tags"] as const,
};
const page: GroupChangesPage = {
  ...query, scopeRevision, asOf: "2026-12-28T00:01:00.000Z", hasMore: false,
  items: [{ ...item, fields: [...item.fields] }, { ...item, fields: [...item.fields] }],
};
const unexpectedAccessError = (error: InventoryError) => assert.fail(JSON.stringify(error));
const unexpectedMissing = () => assert.fail("unexpected scope invalidation");

test("history starts closed without requesting data", () => {
  const html = renderToStaticMarkup(createElement(view.GroupChanges, {
    inventory: { getGroupChanges: async () => assert.fail("initial render must not read") },
    scope: query, scopeRevision, onAccessError: unexpectedAccessError, onScopeMissing: unexpectedMissing,
  }));
  assert.match(html, /data-testid="group-changes-toggle" aria-expanded="false"/);
  assert.doesNotMatch(html, /group-changes-field|group-changes-device|group-changes-read|group-changes-row/);
});

test("results render every event, including identical events, timestamps and Korean fields", () => {
  const fullPage = { ...page, items: Array.from({ length: 20 }, (_, index) => page.items[index % 2]), hasMore: true };
  const html = renderToStaticMarkup(createElement(view.GroupChangesResults, { page: fullPage }));
  assert.equal([...html.matchAll(/data-testid="group-changes-row"/g)].length, 20);
  assert.equal([...html.matchAll(/datetime="2026-12-28T00:00:00\.000Z"/gi)].length, 20);
  assert.match(html, /datetime="2026-12-28T00:01:00\.000Z"/i);
  assert.match(html, /기기 ID<\/dt><dd>device-a.*등록 세대<\/dt><dd>2.*기록된 작업자 ID<\/dt><dd>actor-a/);
  assert.match(html, /별칭, 그룹, 담당자, 태그/);
  assert.match(html, /data-testid="group-changes-more"/);
  const empty = renderToStaticMarkup(createElement(view.GroupChangesResults, { page: { ...page, items: [] } }));
  assert.match(empty, /조건에 맞는 분류 변경 이력이 없습니다/);
  assert.doesNotMatch(empty, /group-changes-row|group-changes-more/);
});

test("late successes after a filter change or collapse are discarded", async () => {
  const published: InventoryResult<GroupChangesPage>[] = [];
  const requests = [query, { ...query, field: "group", device: "device-a" } as const].map(selected => {
    const controller = new AbortController();
    const reply = Promise.withResolvers<InventoryResult<GroupChangesPage>>();
    const request = view.readGroupChanges({
      getGroupChanges(actual, options) {
        assert.deepEqual(actual, selected);
        assert.deepEqual(options, { scopeRevision, signal: controller.signal });
        return reply.promise;
      },
    }, selected, { scopeRevision, signal: controller.signal }, unexpectedAccessError,
    result => published.push(result), unexpectedMissing);
    controller.abort();
    return { request, reply, selected };
  });

  const latest = { ok: true, data: page } as const;
  await view.readGroupChanges({ getGroupChanges: async () => latest },
    query, { scopeRevision, signal: new AbortController().signal },
    unexpectedAccessError, result => published.push(result), unexpectedMissing);
  for (const { reply, selected } of requests) reply.resolve({ ok: true, data: { ...page, ...selected } });
  await Promise.all(requests.map(({ request }) => request));
  assert.deepEqual(published, [latest]);
});

test("only a current history 404 invalidates the parent health summary", async () => {
  const missing = { status: 404, code: "not-found" } as const;
  const selected = { ...query, groupId: "last-device-group" };
  const invalidations: InventoryError[] = [];
  for (const cancelled of [true, false]) {
    const controller = new AbortController();
    const reply = Promise.withResolvers<InventoryResult<GroupChangesPage>>();
    const request = view.readGroupChanges({ getGroupChanges: () => reply.promise },
      selected, { scopeRevision, signal: controller.signal }, unexpectedAccessError,
      () => assert.fail("404 must not settle in history"), error => invalidations.push(error));
    if (cancelled) controller.abort();
    reply.resolve({ ok: false, error: missing });
    await request;
    assert.deepEqual(invalidations, cancelled ? [] : [missing]);
  }
});

test("late 401 and 403 are reported only to the originating active session", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    for (const replaced of [false, true]) {
      const controller = new AbortController();
      const reply = Promise.withResolvers<InventoryResult<GroupChangesPage>>();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (failure: InventoryError) => errors.push(failure) };
      const request = view.readGroupChanges({ getGroupChanges: () => reply.promise },
        query, { scopeRevision, signal: controller.signal },
        failure => reportSessionAccessError(current, origin, failure),
        () => assert.fail("aborted request must not publish"), unexpectedMissing);
      controller.abort();
      if (replaced) current = { ...current, session: {} };
      reply.resolve({ ok: false, error });
      await request;
      assert.deepEqual(errors, replaced ? [] : [error]);
    }
  }
});
