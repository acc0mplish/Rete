import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  AssetLookup, AssetRecord, InventoryError, InventoryResult, ManagementSession,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer;
let view: typeof import("../../src/components/management/AssetLookup.tsx");
let reportSessionAccessError: typeof import("../../src/components/management/ManagementShell.tsx").reportSessionAccessError;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/AssetLookup.tsx") as typeof view;
  ({ reportSessionAccessError } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});

after(async () => { await vite?.close(); });

const siteId = " 서울 +& ";
const asOf = "2026-12-27T00:00:00.000Z";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin-1", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: asOf,
  scope: { sites: [{ id: siteId, label: "본사" }], groups: [], os: [] },
};
const active = {
  kind: "active", siteId, name: "현장 기기", generation: 2, lastReportAt: null,
  suspended: true, collectionOutage: true, event: "replaced", recordedAt: asOf,
} as const;
const data: AssetLookup = { id: "Exact-ID", asOf, scopeRevision: session.scopeRevision, record: active };
const unexpected = () => assert.fail("unexpected access error");

test("SSR renders unique collapsed controls only for supported administrators", () => {
  const props = {
    inventory: { getAssetLookup: async () => assert.fail("collapsed panel must not read") },
    session,
    onAccessError: unexpected,
  };
  const control = () => createElement(view.AssetLookup, props);
  const markup = renderToStaticMarkup(createElement("div", null, control(), control()));
  assert.match(markup, /data-testid="asset-lookup-toggle" aria-expanded="false"/);
  assert.doesNotMatch(markup, /data-testid="asset-lookup-(id|generation|read|result)"/);
  const ids = Array.from(markup.matchAll(/aria-controls="([^"]+)"/g), match => match[1]);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(renderToStaticMarkup(createElement(view.AssetLookup, { ...props, inventory: {} })), "");
  assert.equal(renderToStaticMarkup(createElement(view.AssetLookup, {
    ...props, session: { ...session, principal: { ...session.principal, role: "viewer" } },
  })), "");
});

test("expected generation accepts only canonical positive safe integers", () => {
  for (const value of ["", "0", "-1", "+1", "01", "1.0", "1e2", " 1", "1 ", "1\n", "１", "9007199254740992"]) {
    assert.equal(view.parseExpectedGeneration(value), null, JSON.stringify(value));
  }
  assert.equal(view.parseExpectedGeneration("1"), 1);
  assert.equal(view.parseExpectedGeneration("9007199254740991"), Number.MAX_SAFE_INTEGER);
});

test("results compare only recorded generations and preserve simultaneous report warnings", () => {
  const render = (record: AssetRecord | null, expected: number | null) =>
    renderToStaticMarkup(createElement(view.AssetLookupResult, { data: { ...data, record }, expected }));
  const markup = render(active, 2);
  for (const label of ["활성 등록", "현장 기기", " 서울 +&amp; ", "설치본 교체", "보고 수신 이력 없음", "보고 정지", "사업장 보고 수집 장애", ">일치<"]) {
    assert.ok(markup.includes(label), label);
  }
  assert.doesNotMatch(markup, /첫 보고 대기/);
  assert.match(render(active, 1), />불일치</);
  assert.doesNotMatch(render(active, null), /기대 세대 대조/);
  assert.match(render({ ...active, lastReportAt: "2026-12-27T00:00:00.001Z" }, null), /조회 기준 시각보다 늦습니다/);
  assert.doesNotMatch(render({ ...active, lastReportAt: asOf }, null), /조회 기준 시각보다 늦습니다/);
  assert.match(render({ kind: "planned", siteId, name: "설치 예정 자산" }, 2), /설치 예정.*비교 불가/);
  assert.match(render({ kind: "retired", siteId, generation: 2, retiredAt: asOf }, 2), /퇴역.*>일치<.*퇴역 기록이 보존/);
  assert.match(render(null, 2), /확인 가능한 기록 없음.*비교 불가/);
});

test("an active unsuspended installation without a report shows first-report waiting", () => {
  const markup = renderToStaticMarkup(createElement(view.AssetLookupResult, {
    data: { ...data, record: { ...active, suspended: false } }, expected: null,
  }));
  assert.match(markup, /첫 보고 대기/);
  assert.doesNotMatch(markup, /보고 수신 이력 없음|보고 정지/);
});

test("read sends only exact ID, revision and signal, and validates the exact site ID", async () => {
  const { signal } = new AbortController();
  const read = (reply: AssetLookup) => view.readAssetLookup({
    session, onAccessError: unexpected,
    inventory: { getAssetLookup: async (id, request) => {
      assert.equal(id, data.id);
      assert.deepEqual(request, { scopeRevision: session.scopeRevision, signal });
      return { ok: true, data: reply };
    } },
  }, data.id, signal);
  assert.deepEqual(await read(data), { ok: true, data });
  const empty = { ...data, record: null };
  assert.deepEqual(await read(empty), { ok: true, data: empty });
  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
  assert.deepEqual(await read({ ...data, id: data.id.toLowerCase() }), unavailable);
  assert.deepEqual(await read({ ...data, record: { ...active, siteId: siteId.trim() } }), unavailable);
});

test("canceled requests discard success and ordinary errors, but report live-session 401 and 403", async () => {
  const replies: InventoryResult<AssetLookup>[] = [
    { ok: true, data },
    { ok: false, error: { status: 503, code: "unavailable" } },
    { ok: false, error: { status: 401, code: "unauthenticated" } },
    { ok: false, error: { status: 403, code: "forbidden" } },
  ];
  for (const reply of replies) {
    for (const replaced of [false, true]) {
      const pending = Promise.withResolvers<InventoryResult<AssetLookup>>();
      const controller = new AbortController();
      const errors: InventoryError[] = [];
      const origin = {};
      let current = { session: origin, report: (error: InventoryError) => { errors.push(error); } };
      const request = view.readAssetLookup({
        session,
        inventory: { getAssetLookup: () => pending.promise },
        onAccessError: error => reportSessionAccessError(current, origin, error),
      }, data.id, controller.signal);

      controller.abort();
      if (replaced) current = { ...current, session: {} };
      pending.resolve(reply);
      assert.equal(await request, null);
      assert.deepEqual(errors, !reply.ok && !replaced && reply.error.status !== 503 ? [reply.error] : []);
    }
  }
});
