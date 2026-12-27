import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PAGE_SIZE, REPORT_STATES } from "../../src/components/management/contracts.ts";
import type {
  ClientQuery, InventoryResult, InventoryScenario, ScopedInventoryRequest,
} from "../../src/components/management/contracts.ts";
import { createInventory } from "./fixtures.ts";

const query: ClientQuery = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
  cursor: null, limit: DEFAULT_PAGE_SIZE,
};
const request: ScopedInventoryRequest = {
  scenario: { session: "admin", scope: "primary", scopeRevision: "r1", outage: false, fail: null, delayMs: 0 },
  scopeRevision: "r1",
};

function scenario(overrides: Partial<InventoryScenario>): ScopedInventoryRequest {
  return { ...request, scenario: { ...request.scenario, ...overrides } };
}

function ready<Value>(result: InventoryResult<Value>): Value {
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

test("A2 등록 1,212대와 예정 20대를 분리하고 지연 100대를 연속 두 페이지로 반환", async () => {
  const inventory = createInventory();
  const all = ready(await inventory.listClients(query, request));
  assert.deepEqual(all.counts, { normal: 1060, delayed: 100, "long-unreported": 40, "never-reported": 12, pending: 0 });
  assert.equal(all.total, 1212);
  assert.equal(all.planned, 20);
  assert.equal(all.items.length, 50);
  assert.equal(new Set(all.items.map(row => row.site.id)).size, 3);
  assert.equal(new Set(all.items.map(row => row.os)).size, 3);
  assert.ok(all.items.some(row => row.group === null));
  assert.ok(all.items.some(row => row.owner === null));
  assert.ok(all.items.every(row => !row.id.includes("planned")));
  for (const [suffix, ageSeconds, expected] of [
    ["0001", 180, "normal"], ["0002", 181, "delayed"],
    ["0003", 900, "delayed"], ["0004", 901, "long-unreported"],
  ] as const) {
    const row = all.items.find(item => item.id.endsWith(suffix));
    assert.ok(row?.lastReportAt);
    assert.equal((Date.parse(all.asOf) - Date.parse(row.lastReportAt)) / 1000, ageSeconds);
    assert.equal(row.reportState, expected);
  }

  const delayed = { ...query, status: "delayed" } as const;
  const first = ready(await inventory.listClients(delayed, request));
  assert.ok(first.nextCursor);
  const second = ready(await inventory.listClients({ ...delayed, cursor: first.nextCursor }, request));
  const full = ready(await inventory.listClients({ ...delayed, limit: 100 }, request));
  assert.deepEqual(first.counts, all.counts);
  assert.equal(first.total, 100);
  assert.equal(second.total, 100);
  assert.equal(second.planned, 20);
  assert.equal(second.nextCursor, null);
  assert.equal(first.asOf, second.asOf);
  assert.deepEqual([...first.items, ...second.items], full.items);
  assert.equal(new Set(full.items.map(row => row.id)).size, 100);
  assert.ok(full.items.every(row => row.reportState === "delayed"));
});

test("검색과 사업장·그룹·OS를 먼저 적용한 뒤 상태 필터로 결과를 좁힘", async () => {
  const inventory = createInventory();
  const session = ready(await inventory.getSession(request));
  const [site] = session.scope.sites;
  const group = session.scope.groups.find(option => option.siteId === site.id);
  assert.ok(group);
  const search = { ...query, q: " 서울 ".normalize("NFD"), site: site.id, group: group.id, os: "macos" } as const;
  const page = ready(await inventory.listClients(search, request));
  assert.ok(page.total > 0);
  assert.ok(page.items.every(row => row.alias?.includes("서울") && row.site.id === site.id
    && row.group?.id === group.id && row.os === "macos"));
  assert.equal(REPORT_STATES.reduce((sum, state) => sum + page.counts[state], 0), page.total);
  const delayed = ready(await inventory.listClients({ ...search, status: "delayed" }, request));
  assert.deepEqual(delayed.counts, page.counts);
  assert.equal(delayed.total, page.counts.delayed);

  const empty = ready(await inventory.listClients({ ...query, q: "없는 시험 기기" }, request));
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.nextCursor, null);
  assert.ok(REPORT_STATES.every(state => empty.counts[state] === 0));
});

test("A1·A3 동명 기기는 ID로 구별하고 조회 범위 밖 ID는 동일한 404 반환", async () => {
  const inventory = createInventory();
  const viewerRequest = scenario({ session: "viewer" });
  const viewer = ready(await inventory.getSession(viewerRequest));
  assert.deepEqual(viewer.permissions, { clients: true, organization: false });
  assert.equal(viewer.scope.sites.length, 1);
  const viewerPage = ready(await inventory.listClients(query, viewerRequest));
  assert.equal(viewerPage.total, 404);
  assert.ok(viewerPage.planned < 20);
  assert.ok(viewerPage.items.every(row => row.site.id === viewer.scope.sites[0].id));

  const name = "공용 운영 단말";
  const pair = ready(await inventory.listClients({ ...query, q: name, limit: 1 }, request));
  assert.ok(pair.nextCursor);
  const next = ready(await inventory.listClients({ ...query, q: name, limit: 1, cursor: pair.nextCursor }, request));
  const [left] = pair.items;
  const [right] = next.items;
  assert.equal(left.name, name);
  assert.equal(right.name, name);
  assert.ok(left.id < right.id);
  for (const item of [left, right]) {
    assert.equal(ready(await inventory.getDevice(item.id, request)).device.id, item.id);
  }

  const missing = { ok: false, error: { status: 404, code: "not-found" } };
  assert.deepEqual(await inventory.getDevice("unknown", viewerRequest), missing);
  assert.deepEqual(await inventory.getDevice(right.id, viewerRequest), missing);
  assert.deepEqual(await inventory.getDevice(left.id, scenario({ scope: "alternate" })), missing);
  assert.equal(ready(await inventory.getDevice(left.id, viewerRequest)).device.history.kind, "missing");

  const alternate = scenario({ scope: "alternate" });
  const alternatePage = ready(await inventory.listClients({ ...query, limit: 100 }, alternate));
  assert.equal(alternatePage.items.length, alternatePage.total);
  assert.ok(alternatePage.total > 0);
  for (const item of alternatePage.items) {
    assert.deepEqual(await inventory.getDevice(item.id, request), missing);
  }
});

test("A4 장애 사업장만 이전 보고 시각과 판정을 유지하고 복구 후 재계산", async () => {
  const inventory = createInventory();
  const base = ready(await inventory.listClients(query, request));
  const outageRequest = scenario({ outage: true });
  const outage = ready(await inventory.listClients(query, outageRequest));
  assert.equal(outage.asOf, base.asOf);
  assert.equal(outage.total, base.total);
  assert.equal(outage.collection.length, 1);
  assert.equal(outage.counts.pending, 1);
  assert.ok(outage.counts["long-unreported"] < base.counts["long-unreported"]);
  const [siteOutage] = outage.collection;
  assert.ok(siteOutage.lastConfirmedAt);
  assert.ok(siteOutage.lastConfirmedAt < outage.asOf);
  for (const row of outage.items) {
    const before = base.items.find(item => item.id === row.id);
    assert.ok(before);
    if (row.site.id !== siteOutage.site.id) assert.deepEqual(row, before);
    if (row.lastReportAt !== null && row.site.id === siteOutage.site.id) {
      assert.ok(row.lastReportAt <= siteOutage.lastConfirmedAt);
    }
  }

  const changed = outage.items.find(row => row.reportState === "delayed"
    && base.items.find(before => before.id === row.id)?.reportState === "long-unreported");
  const pending = outage.items.find(row => row.reportState === "pending");
  const unaffected = outage.items.find(row => row.site.id !== siteOutage.site.id);
  assert.ok(changed && pending && unaffected);
  const frozen = ready(await inventory.getDevice(changed.id, outageRequest)).device;
  assert.deepEqual(frozen.collectionOutage, siteOutage);
  assert.equal(frozen.reportState, changed.reportState);
  assert.equal(frozen.lastReportAt, changed.lastReportAt);
  assert.equal(ready(await inventory.getDevice(pending.id, outageRequest)).device.reportState, "pending");
  assert.equal(ready(await inventory.getDevice(unaffected.id, outageRequest)).device.collectionOutage, null);
  assert.equal(ready(await inventory.getDevice(changed.id, request)).device.reportState, "long-unreported");
  assert.deepEqual(ready(await inventory.listClients(query, request)), base);
});

test("A5 커서는 검색·정렬·페이지 크기·권한·범위·리비전·수집 상태에 바인딩", async () => {
  const inventory = createInventory();
  const page = ready(await inventory.listClients(query, request));
  assert.ok(page.nextCursor);
  const cursorQuery = { ...query, cursor: page.nextCursor };
  const expired = { ok: false, error: { status: 400, code: "cursor-expired" } };
  for (const changedQuery of [
    { ...cursorQuery, q: "서울" },
    { ...cursorQuery, sort: { by: "name", direction: "desc" } },
    { ...cursorQuery, limit: 100 },
    { ...cursorQuery, cursor: "unknown" },
  ] satisfies ClientQuery[]) {
    assert.deepEqual(await inventory.listClients(changedQuery, request), expired);
  }
  for (const changedRequest of [
    scenario({ session: "viewer" }),
    scenario({ scope: "alternate" }),
    scenario({ outage: true }),
    scenario({ scopeRevision: "r2" }),
    { ...scenario({ scopeRevision: "r2" }), scopeRevision: "r2" },
  ]) {
    assert.deepEqual(await inventory.listClients(cursorQuery, changedRequest), expired);
  }

  assert.deepEqual(await inventory.getDevice(page.items[0].id, scenario({ scopeRevision: "r2" })), {
    ok: false, error: { status: 404, code: "not-found" },
  });
  for (const invalidQuery of [
    { ...query, limit: 0 }, { ...query, limit: 101 }, { ...query, limit: 2.5 }, { ...query, site: "unknown" },
  ]) {
    assert.deepEqual(await inventory.listClients(invalidQuery, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
});

test("세션 오류 우선 적용, 요청별 조회 실패 후 재시도", async () => {
  const inventory = createInventory();
  const page = ready(await inventory.listClients(query, request));
  const id = page.items[0].id;
  for (const [session, status, code] of [
    ["anonymous", 401, "unauthenticated"], ["unaffiliated", 403, "no-membership"],
  ] as const) {
    const expected = { ok: false, error: { status, code } };
    assert.deepEqual(await inventory.getSession(scenario({ session, fail: "me" })), expected);
    assert.deepEqual(await inventory.listClients(query, scenario({ session, fail: "clients" })), expected);
    assert.deepEqual(await inventory.getDevice(id, scenario({ session, fail: "detail" })), expected);
  }

  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
  assert.deepEqual(await inventory.getSession(scenario({ fail: "me" })), unavailable);
  assert.deepEqual(await inventory.listClients(query, scenario({ fail: "clients" })), unavailable);
  assert.deepEqual(await inventory.getDevice(id, scenario({ fail: "detail" })), unavailable);
  assert.equal(ready(await inventory.getSession(request)).permissions.organization, true);
  assert.deepEqual(ready(await inventory.listClients(query, request)), page);
  assert.equal(ready(await inventory.getDevice(id, request)).device.id, id);
});

test("지연 요청은 호출 시점 조건을 유지하고 새 요청보다 늦게 완료", async () => {
  const inventory = createInventory();
  const controls = { ...request.scenario, delayMs: 20 };
  const firstQuery = { ...query, q: "서울", sort: { ...query.sort } };
  const settled: string[] = [];
  const earlier = inventory.listClients(firstQuery, { ...request, scenario: controls }).then(result => {
    settled.push("이전");
    return ready(result);
  });
  controls.scope = "alternate";
  firstQuery.q = "없는 시험 기기";
  firstQuery.sort.direction = "desc";
  const current = ready(await inventory.listClients(firstQuery, request));
  settled.push("현재");
  assert.equal(current.total, 0);
  const previous = await earlier;
  assert.deepEqual(settled, ["현재", "이전"]);
  assert.deepEqual(previous, ready(await inventory.listClients({ ...query, q: "서울" }, request)));
});

test("지연 0ms에서 호출 직후 취소하면 세 요청 모두 AbortError로 거부", async () => {
  const inventory = createInventory();
  const id = ready(await inventory.listClients(query, request)).items[0].id;
  const controller = new AbortController();
  const immediate = { ...scenario({ delayMs: 0 }), signal: controller.signal };
  const session = inventory.getSession(immediate);
  const clients = inventory.listClients(query, immediate);
  const device = inventory.getDevice(id, immediate);
  controller.abort();
  await Promise.all([session, clients, device].map(pending => assert.rejects(pending, { name: "AbortError" })));
});

test("시작 전과 지연 중 각각 AbortError로 요청 취소", async () => {
  const inventory = createInventory();
  const controller = new AbortController();
  const delayed = { ...scenario({ delayMs: 100 }), signal: controller.signal };
  const pending = inventory.listClients(query, delayed);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(inventory.getSession(delayed), { name: "AbortError" });
  await assert.rejects(inventory.getDevice("unknown", delayed), { name: "AbortError" });
});

test("대체 조직 조회자는 검색 없이 신규 사업장의 등록·예정 0대를 확인", async () => {
  const inventory = createInventory();
  const viewer = scenario({ session: "viewer", scope: "alternate" });
  const session = ready(await inventory.getSession(viewer));
  assert.deepEqual(session.permissions, { clients: true, organization: false });
  assert.equal(session.scope.sites.length, 1);
  assert.deepEqual(session.scope.groups, []);
  const page = ready(await inventory.listClients(query, viewer));
  assert.equal(page.total, 0);
  assert.equal(page.planned, 0);
  assert.deepEqual(page.items, []);
  assert.equal(page.nextCursor, null);
  assert.ok(REPORT_STATES.every(state => page.counts[state] === 0));
  assert.deepEqual(ready(await inventory.listClients({ ...query, site: session.scope.sites[0].id }, viewer)), page);

  const admin = scenario({ scope: "alternate" });
  const noMatch = ready(await inventory.listClients({ ...query, q: "없는 시험 기기" }, admin));
  assert.equal(noMatch.total, 0);
  assert.equal(noMatch.planned, 3);
  assert.equal(ready(await inventory.listClients(query, admin)).total, 36);
});

test("신규 사업장에 기존 사업장 장애·목록·상세 비노출", async () => {
  const inventory = createInventory();
  const viewer = scenario({ session: "viewer", scope: "alternate", outage: true });
  const admin = ready(await inventory.listClients(query, scenario({ scope: "alternate", outage: true })));
  assert.equal(admin.items.length, 36);
  assert.equal(admin.collection.length, 1);
  const page = ready(await inventory.listClients(query, viewer));
  assert.deepEqual(page.collection, []);
  assert.deepEqual(page.items, []);
  assert.equal(page.planned, 0);
  for (const row of admin.items) {
    assert.deepEqual(await inventory.getDevice(row.id, viewer), {
      ok: false, error: { status: 404, code: "not-found" },
    });
  }
});
