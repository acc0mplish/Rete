import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { GroupImpactPage, GroupImpactResult, InventoryError } from "../../src/components/management/contracts.ts";
import type * as ImpactView from "../../src/components/management/GroupImpact.tsx";
import type * as Shell from "../../src/components/management/ManagementShell.tsx";

let vite: ViteDevServer;
let view: typeof ImpactView;
let reportSessionAccessError: typeof Shell.reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)), configFile: false, appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupImpact.tsx");
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});
after(async () => { await vite?.close(); });

const site = { id: "site-a", label: "서울" };
const scopeRevision = "revision";
const targets = [
  { id: "device-a", editVersion: "a".repeat(64) },
  { id: "device-b", editVersion: "b".repeat(64) },
];
const rows = targets.map(target => ({ ...target, site, group: null }));
const afterCounts = { inventory: 2, policy: 1, watches: 3 };
const zero = { inventory: 0, policy: 0, watches: 0 };
const page: GroupImpactPage = {
  scopeRevision, siteId: site.id, group: "지원", asOf: "2026-12-28T00:00:00.000Z", after: afterCounts,
  items: targets.map(target => ({ ...target, before: zero, changed: true })),
};
const unexpected = () => assert.fail("unexpected callback");
const props = { rows, targets, group: page.group, scopeRevision, onAccessError: unexpected };

test("impact SSR renders a non-submit manual button without reading, and results show per-device counts", () => {
  const initial = renderToStaticMarkup(createElement(view.GroupImpact, {
    ...props, inventory: { previewGroupImpact: async () => assert.fail("SSR must not read") },
  }));
  assert.match(initial, /type="button" data-testid="group-impact-read"/);
  assert.doesNotMatch(initial, /group-impact-result|group-impact-row/);

  const html = renderToStaticMarkup(createElement(view.GroupImpactResults, {
    siteLabel: site.label, page: { ...page, items: [page.items[0], { ...page.items[1], changed: false, before: afterCounts }] },
  }));
  assert.equal([...html.matchAll(/data-testid="group-impact-row"/g)].length, 2);
  assert.match(html, /서울 · 예정 그룹 지원 · 2대/);
  assert.match(html, /device-a · 그룹 변경/);
  assert.match(html, /device-b · 변경 없음/);
  assert.match(html, /현재 · 자산 0 · 정책 0 · 보고 확인 작업 0/);
  assert.match(html, /변경 후 · 자산 2 · 정책 1 · 보고 확인 작업 3/);
  assert.ok(html.toLowerCase().includes(`datetime="${page.asOf.toLowerCase()}"`));
});

test("impact sends only the reviewed fields and rejects results for a different review", async () => {
  const controller = new AbortController();
  const valid = { ok: true, data: page } as const;
  for (const data of [
    page, { ...page, scopeRevision: "old" }, { ...page, siteId: "other" },
    { ...page, group: " 지원 " }, { ...page, items: page.items.toReversed() },
    { ...page, items: [{ ...page.items[0], editVersion: targets[1].editVersion }, page.items[1]] },
    { ...page, items: [{ ...page.items[0], changed: false }, page.items[1]] },
    { ...page, items: page.items.slice(0, 1) },
  ]) {
    const published: GroupImpactResult[] = [];
    await view.readGroupImpact({ ...props, inventory: { previewGroupImpact: async (body, request) => {
      assert.deepEqual(body, { targets, group: page.group });
      assert.deepEqual(request, { scopeRevision, signal: controller.signal });
      return { ok: true, data };
    } } }, controller.signal, result => published.push(result));
    assert.deepEqual(published, [data === page ? valid : { ok: false, error: { status: 503, code: "unavailable" } }]);
  }
});

for (const field of [null, "inventory", "policy", "watches"] as const) {
  const outcome = field ? `rejects nonzero before.${field}` : "accepts all-zero before counts";
  test(`impact ${outcome} for a currently unassigned device`, async () => {
    const before = field ? { ...zero, [field]: 1 } : zero;
    const data = { ...page, items: [page.items[0], { ...page.items[1], before }] };
    const published: GroupImpactResult[] = [];
    await view.readGroupImpact({
      ...props, inventory: { previewGroupImpact: async () => ({ ok: true, data }) },
    }, new AbortController().signal, result => published.push(result));
    assert.deepEqual(published, [field
      ? { ok: false, error: { status: 503, code: "unavailable" } }
      : { ok: true, data }]);
  });
}

test("an explicit group removal can leave an unassigned target unchanged", async () => {
  const data = {
    ...page, group: null, after: zero, items: [{ ...page.items[0], changed: false }],
  };
  const published: GroupImpactResult[] = [];
  await view.readGroupImpact({
    ...props, targets: targets.slice(0, 1), rows: rows.slice(0, 1), group: null,
    inventory: { previewGroupImpact: async () => ({ ok: true, data }) },
  }, new AbortController().signal, result => published.push(result));
  assert.deepEqual(published, [{ ok: true, data }]);
});

test("canceled impact reads discard success and stale targets", async () => {
  for (const result of [
    { ok: true, data: page }, { ok: false, error: { status: 404, code: "not-found" } },
    { ok: false, error: { status: 409, code: "stale-assignment" } },
  ] as const) {
    const controller = new AbortController();
    const reply = Promise.withResolvers<GroupImpactResult>();
    const pending = view.readGroupImpact({ ...props, inventory: { previewGroupImpact: () => reply.promise } },
      controller.signal, unexpected);
    controller.abort();
    reply.resolve(result);
    await pending;
  }
});

test("canceled impact reads forward late authorization errors through the current session guard", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" }, { status: 403, code: "forbidden" },
  ] as const) {
    for (const replaced of [false, true]) {
      const controller = new AbortController();
      const reply = Promise.withResolvers<GroupImpactResult>();
      const errors: InventoryError[] = [];
      const origin = {};
      const current = { session: origin, report: (failure: InventoryError) => errors.push(failure) };
      const pending = view.readGroupImpact({
        ...props, inventory: { previewGroupImpact: () => reply.promise },
        onAccessError: failure => reportSessionAccessError(current, origin, failure),
      }, controller.signal, unexpected);
      controller.abort();
      if (replaced) current.session = {};
      reply.resolve({ ok: false, error });
      await pending;
      assert.deepEqual(errors, replaced ? [] : [error]);
    }
  }
});
