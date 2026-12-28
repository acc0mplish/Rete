import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  GroupPreflightPage, GroupPreflightQuery, InventoryResult,
} from "../../src/components/management/contracts.ts";
import type * as PreflightView from "../../src/components/management/GroupPreflight.tsx";
import type * as HealthView from "../../src/components/management/GroupHealth.tsx";

let vite: ViteDevServer | undefined;
let view: typeof PreflightView;
let health: typeof HealthView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupPreflight.tsx") as typeof PreflightView;
  health = await vite.ssrLoadModule("/src/components/management/GroupHealth.tsx") as typeof HealthView;
});
after(async () => { await vite?.close(); });

const scope = { siteId: "서울 사업장", groupId: "a".repeat(64) };
const query: GroupPreflightQuery = { ...scope, reason: null, device: null };
const scopeRevision = "revision";
const page: GroupPreflightPage = {
  ...query, scopeRevision, asOf: "2026-12-28T00:01:00.000Z", total: 2,
  counts: { space: 1, windows: 1, macos: 0, linux: 0, unknown: 1, evidence: 1, clear: 0 },
  items: [
    {
      id: "device-a", generation: 2, os: "windows", status: "insufficient",
      preflight: {
        arch: "x64", requiredMiB: 512, space: "insufficient", receivedAt: "2026-12-28T00:00:00.000Z",
        install: "system", service: "stopped", tray: "unknown", session: "active",
      },
    },
    { id: "device-b", generation: 3, os: "unknown", status: "never", preflight: null },
  ],
};
const missing = { status: 404, code: "not-found" } as const;
const unexpected = () => assert.fail("unexpected callback");
const gapQuery = { ...query, gap: "stale", os: "windows", device: "device-a" } as const;
const gapPage = {
  ...page, ...gapQuery, total: 1,
  counts: { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 1, clear: 0 },
  items: [{ id: "device-a", generation: 2, os: "windows", status: "stale", preflight: null }],
} satisfies GroupPreflightPage;

test("group preflight starts closed without rendering filters or reading", () => {
  const html = renderToStaticMarkup(createElement(view.GroupPreflight, {
    inventory: { getGroupPreflight: async () => assert.fail("initial render must not read") },
    scope, scopeRevision, onAccessError: unexpected, onScopeMissing: unexpected,
  }));
  assert.match(html, /data-testid="group-preflight-toggle" aria-expanded="false"/);
  assert.doesNotMatch(html, /group-preflight-os|group-preflight-reason|group-preflight-device|group-preflight-read|group-preflight-row/);
});

test("group preflight renders seven counts, the display limit and actionable evidence", () => {
  const html = renderToStaticMarkup(createElement(view.GroupPreflightResults, { page, onFollow: unexpected }));
  assert.equal([...html.matchAll(/<dd>[01]대<\/dd>/g)].length, 7);
  assert.equal([...html.matchAll(/data-testid="group-preflight-row"/g)].length, 2);
  assert.equal([...html.matchAll(/data-testid="group-preflight-follow"/g)].length, 2);
  assert.ok(html.toLowerCase().includes(`datetime="${page.asOf.toLowerCase()}"`));
  assert.match(html, /전체 2대 · 현재 2대 표시 · 최대 20대/);
  assert.match(html, /기기 한 대가 여러 사유에 집계/);
  assert.match(html, /설치 공간 부족 · Windows 서비스·트레이·세션 확인 · 진단 미확인/);
  assert.match(html, /Windows 서비스 관리에서 Rete 서비스 상태와 오류를 확인/);
  assert.match(html, /첫 보고 미수신/);
  assert.match(html, /등록 세대<\/dt><dd>3<\/dd>/);
  assert.doesNotMatch(html, /group-preflight-applied-gap/);
  const empty = renderToStaticMarkup(createElement(view.GroupPreflightResults, {
    page: { ...page, reason: "clear", items: [] }, onFollow: unexpected,
  }));
  assert.match(empty, /전체 2대 · 현재 0대 표시/);
  assert.match(empty, /조건에 맞는 기기가 없습니다/);
  assert.doesNotMatch(empty, /group-preflight-row"/);
});

test("group preflight renders the applied gap and the count before reason filtering", () => {
  const html = renderToStaticMarkup(createElement(view.GroupPreflightResults, {
    page: gapPage, onFollow: unexpected,
  }));
  assert.match(html, /data-testid="group-preflight-applied-gap"[^>]*>[^<]*보고 지연 또는 미래 시각/);
  assert.match(html, /적용 운영체제 · Windows/);
  assert.match(html, /전체 1대 · 현재 1대 표시/);
  assert.match(html, /data-testid="group-preflight-row"/);
  assert.match(html, /최근 보고가 지연[^<]*보고 시각이 미래/);

  const empty = renderToStaticMarkup(createElement(view.GroupPreflightResults, {
    page: { ...gapPage, reason: "clear", items: [] }, onFollow: unexpected,
  }));
  assert.match(empty, /data-testid="group-preflight-applied-gap"/);
  assert.match(empty, /전체 1대 · 현재 0대 표시/);
  assert.match(empty, /운영체제, 기기 ID, 근거 조건[^<]*사유 필터를 적용하기 전/);
  assert.doesNotMatch(empty, /group-preflight-row"/);
});

test("group preflight results name the applied OS even when no devices match", () => {
  const filtered: GroupPreflightPage = {
    ...page, os: "linux", total: 0, items: [],
    counts: { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 0, clear: 0 },
  };
  const html = renderToStaticMarkup(createElement(view.GroupPreflightResults, {
    page: filtered, onFollow: unexpected,
  }));
  assert.match(html, /적용 운영체제 · Linux/);
  assert.match(html, /전체 0대 · 현재 0대 표시 · 최대 20대/);
  assert.match(html, /조건에 맞는 기기가 없습니다/);
  assert.doesNotMatch(html, /group-preflight-row"/);
});

test("preflight reads publish only responses that match the requested OS", async () => {
  const windowsPage: GroupPreflightPage = {
    ...page, os: "windows", total: 1, items: page.items.slice(0, 1),
    counts: { ...page.counts, evidence: 0 },
  };
  const unknownPage: GroupPreflightPage = {
    ...page, os: "unknown", total: 1, items: page.items.slice(1),
    counts: { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 1, clear: 0 },
  };
  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;
  const windowsQuery: GroupPreflightQuery = { ...query, os: "windows" };
  const unknownQuery: GroupPreflightQuery = { ...query, os: "unknown" };
  const cases = [
    { requested: query, returned: page, expected: { ok: true, data: page } },
    { requested: windowsQuery, returned: windowsPage, expected: { ok: true, data: windowsPage } },
    { requested: unknownQuery, returned: unknownPage, expected: { ok: true, data: unknownPage } },
    { requested: windowsQuery, returned: page, expected: unavailable },
    { requested: query, returned: windowsPage, expected: unavailable },
    { requested: windowsQuery, returned: unknownPage, expected: unavailable },
  ] satisfies {
    requested: GroupPreflightQuery;
    returned: GroupPreflightPage;
    expected: InventoryResult<GroupPreflightPage>;
  }[];
  for (const { requested, returned, expected } of cases) {
    const published: InventoryResult<GroupPreflightPage>[] = [];
    await view.readGroupPreflight({
      getGroupPreflight: async actual => {
        assert.deepEqual(actual, requested);
        return { ok: true, data: returned };
      },
    }, requested, { scopeRevision, signal: new AbortController().signal }, unexpected,
    result => published.push(result), unexpected);
    assert.deepEqual(published, [expected], `requested OS ${requested.os}, returned OS ${returned.os}`);
  }
});

test("preflight reads require an exact gap echo and publish request errors", async () => {
  const legacyQuery: GroupPreflightQuery = { ...query, os: "windows", device: "device-a" };
  const legacyPage = { ...page, ...legacyQuery, total: 1, items: page.items.slice(0, 1),
    counts: { ...page.counts, evidence: 0 } };
  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;
  const cases: {
    requested: GroupPreflightQuery;
    returned: GroupPreflightPage | null;
    expected: InventoryResult<GroupPreflightPage>;
  }[] = [
    { requested: gapQuery, returned: gapPage, expected: { ok: true, data: gapPage } },
    { requested: gapQuery, returned: legacyPage, expected: unavailable },
    { requested: legacyQuery, returned: gapPage, expected: unavailable },
    { requested: gapQuery, returned: { ...gapPage, gap: "missing",
      items: [{ ...gapPage.items[0], status: "missing" }] }, expected: unavailable },
    { requested: legacyQuery, returned: legacyPage, expected: { ok: true, data: legacyPage } },
    { requested: gapQuery, returned: null, expected: unavailable },
  ];
  for (const { requested, returned, expected } of cases) {
    const signal = new AbortController().signal;
    const published: InventoryResult<GroupPreflightPage>[] = [];
    const calls: unknown[] = [];
    await view.readGroupPreflight({
      getGroupPreflight: async (actual, request) => {
        calls.push([actual, request]);
        if (returned === null) throw new Error("request failed");
        return { ok: true, data: returned };
      },
    }, requested, { scopeRevision, signal }, unexpected, result => published.push(result), unexpected);
    assert.deepEqual(calls, [[requested, { scopeRevision, signal }]]);
    assert.deepEqual(published, [expected], `requested gap ${requested.gap}, returned gap ${returned?.gap}`);
  }
});

test("a newer exact device read ignores obsolete gap success and 404 responses", async () => {
  for (const stale of [{ ok: true, data: gapPage }, { ok: false, error: missing }] as const) {
    const canceled = new AbortController();
    const reply = Promise.withResolvers<InventoryResult<GroupPreflightPage>>();
    const original = view.readGroupPreflight({ getGroupPreflight: () => reply.promise },
      gapQuery, { scopeRevision, signal: canceled.signal },
      unexpected, unexpected, unexpected);
    canceled.abort();

    const selected = { ...query, device: "device-b" };
    const current = {
      ok: true,
      data: {
        ...page, ...selected, total: 1, items: page.items.slice(1),
        counts: { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 1, clear: 0 },
      },
    } as const;
    const published: InventoryResult<GroupPreflightPage>[] = [];
    await view.readGroupPreflight({
      getGroupPreflight: async actual => {
        assert.deepEqual(actual, selected);
        return current;
      },
    }, selected, { scopeRevision, signal: new AbortController().signal }, unexpected,
    result => published.push(result), unexpected);
    reply.resolve(stale);
    await original;
    assert.deepEqual(published, [current]);
  }
});

test("an active preflight 404 invalidates the parent and never publishes local data", async () => {
  type HealthState = Parameters<typeof health.invalidateGroupHealth>[0];
  const origin: HealthState = {
    kind: "settled",
    result: {
      ok: true,
      data: {
        ...scope, scopeRevision, asOf: page.asOf, total: 2, unassigned: 0,
        reports: { suspended: 0, outage: 0, pending: 0, never: 1, delayed: 0, longUnreported: 0, normal: 1 },
        versions: { below: 0, met: 0, unknown: 0, unconfigured: 1 },
      },
    },
  };
  let parent: HealthState = origin;
  await view.readGroupPreflight({ getGroupPreflight: async () => ({ ok: false, error: missing }) },
    query, { scopeRevision, signal: new AbortController().signal }, unexpected, unexpected,
    error => { parent = health.invalidateGroupHealth(parent, origin, error); });
  assert.deepEqual(parent, { kind: "settled", result: { ok: false, error: missing } });
});

test("canceled preflight requests still notify the session of authentication failures", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    const controller = new AbortController();
    const reply = Promise.withResolvers<InventoryResult<GroupPreflightPage>>();
    const errors: unknown[] = [];
    const request = view.readGroupPreflight({ getGroupPreflight: () => reply.promise },
      query, { scopeRevision, signal: controller.signal }, failure => errors.push(failure), unexpected, unexpected);
    controller.abort();
    reply.resolve({ ok: false, error });
    await request;
    assert.deepEqual(errors, [error]);
  }
});
