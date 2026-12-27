import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyReport, DEFAULT_PAGE_SIZE, outageForSite, previewAccess, registeredTotal, scopedDevice } from "../../src/components/management/contracts.ts";
import type {
  ClientPage, ClientQuery, DeviceRow, Inventory, InventoryResult, ReportClock, ReportState,
  ScopedInventoryRequest,
} from "../../src/components/management/contracts.ts";

const asOf = "2026-12-27T00:30:00.000Z";
const collecting: ReportClock = { kind: "collecting", asOf };

const boundaries = [
  [0, "normal"],
  [180_000, "normal"],
  [180_001, "delayed"],
  [181_000, "delayed"],
  [900_000, "delayed"],
  [900_001, "long-unreported"],
  [901_000, "long-unreported"],
] as const satisfies readonly (readonly [number, ReportState])[];

for (const [ageMs, expected] of boundaries) {
  test(`수신 후 ${ageMs}ms 보고 상태는 ${expected}`, () => {
    const receivedAt = new Date(Date.parse(asOf) - ageMs).toISOString();
    assert.equal(classifyReport(receivedAt, collecting), expected);
  });
}

test("정상 수집 중 보고 이력이 없으면 최초 미보고", () => {
  assert.equal(classifyReport(null, collecting), "never-reported");
});

test("장애 중 마지막 확인 상태를 유지하고 복구 후 다시 계산", () => {
  const receivedAt = "2026-12-27T00:00:00.000Z";
  assert.equal(classifyReport(receivedAt, { kind: "outage", lastConfirmedState: "normal" }), "normal");
  assert.equal(classifyReport(receivedAt, collecting), "long-unreported");
});

test("장애 중 마지막 확인값이 없으면 판정 보류", () => {
  assert.equal(classifyReport(null, { kind: "outage", lastConfirmedState: null }), "pending");
  assert.equal(classifyReport(null, { kind: "outage", lastConfirmedState: "never-reported" }), "never-reported");
});

test("잘못된 수신 시각과 미래 수신 시각 거부", () => {
  assert.throws(() => classifyReport("invalid", collecting), RangeError);
  assert.throws(() => classifyReport("2026-12-27T00:30:00.001Z", collecting), RangeError);
});

const request: ScopedInventoryRequest = {
  scenario: {
    session: "viewer", scope: "primary", scopeRevision: "r1", outage: false, fail: null, delayMs: 0,
  },
  scopeRevision: "r1",
};
const site = { id: "east", label: "동부" };
const row: DeviceRow = {
  id: "installation-1", name: "PC", alias: null, site, group: null, owner: null,
  os: "windows", version: "1.0", lastReportAt: "2026-12-27T00:25:00.000Z", reportState: "delayed",
};

test("A1 익명과 미소속은 세션 및 직접 조회에서 각각 401과 403", () => {
  for (const feature of [undefined, "clients", "organization"] as const) {
    assert.deepEqual(previewAccess("anonymous", feature), {
      ok: false, error: { status: 401, code: "unauthenticated" },
    } satisfies InventoryResult<never>);
    assert.deepEqual(previewAccess("unaffiliated", feature), {
      ok: false, error: { status: 403, code: "no-membership" },
    } satisfies InventoryResult<never>);
  }
});

test("A1 기기 조회자와 조직 관리자의 메뉴 권한과 직접 접근 일치", () => {
  for (const session of ["viewer", "admin"] as const) {
    const access = previewAccess(session);
    assert.ok(access.ok);
    assert.deepEqual(access.data, { clients: true, organization: session === "admin" });
    assert.deepEqual(previewAccess(session, "clients"), access);
    assert.deepEqual(previewAccess(session, "organization"), session === "admin" ? access : {
      ok: false, error: { status: 403, code: "forbidden" },
    });
  }
});

test("A1 범위 밖 동명 설치본과 없는 ID는 동일한 404", () => {
  const all = [row, { ...row, id: "installation-2", site: { id: "west", label: "서부" } }];
  const visible = all.filter(device => device.site.id === site.id);
  assert.deepEqual(scopedDevice(visible, row.id), { ok: true, data: row });
  const missing = scopedDevice(visible, "unknown");
  assert.deepEqual(missing, { ok: false, error: { status: 404, code: "not-found" } });
  assert.deepEqual(scopedDevice(visible, "installation-2"), missing);
});

test("A2 등록 1,212대와 예정 20대 분리, 지연 100대 중 첫 50대", () => {
  const query: ClientQuery = {
    q: "", site: null, group: null, os: null, status: "delayed",
    sort: { by: "name", direction: "asc" }, cursor: null, limit: DEFAULT_PAGE_SIZE,
  };
  const counts = { normal: 1060, delayed: 100, "long-unreported": 40, "never-reported": 12, pending: 0 };
  const response: InventoryResult<ClientPage> = {
    ok: true,
    data: {
      asOf, scopeRevision: request.scopeRevision, collection: [], counts, planned: 20,
      total: registeredTotal(counts, query.status), nextCursor: "page-2",
      items: Array.from({ length: query.limit }, (_, i) => ({ ...row, id: `installation-${i + 1}` })),
    },
  };
  const page = response.data;
  assert.equal(registeredTotal(page.counts, null), 1212);
  assert.equal(registeredTotal({ ...counts, pending: 1 }, null), 1213);
  assert.equal(page.total, 100);
  assert.equal(page.items.length, 50);
  assert.equal(scopedDevice(page.items, "planned-1").ok, false);
});

test("상세 직접 조회에서 해당 사업장 장애와 마지막 확인 시각만 표시", () => {
  const args: Parameters<Inventory["getDevice"]> = [
    row.id, { ...request, scenario: { ...request.scenario, outage: true } },
  ];
  const lastConfirmedAt = "2026-12-27T00:26:00.000Z";
  const collection = [{ site: { ...site }, lastConfirmedAt }];
  const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
  const response: Awaited<ReturnType<Inventory["getDevice"]>> = {
    ok: true,
    data: {
      scopeRevision: args[1].scopeRevision,
      device: {
        ...row, profile: missing, capabilities: [], lastError: missing, history: missing,
        collectionOutage: outageForSite(collection, row.site),
        reportState: classifyReport(row.lastReportAt, { kind: "outage", lastConfirmedState: "normal" }),
      },
    },
  };
  const { device } = response.data;
  assert.equal(device.id, args[0]);
  assert.deepEqual(device.collectionOutage, { site, lastConfirmedAt });
  assert.equal(device.reportState, "normal");
  assert.equal(classifyReport(device.lastReportAt, collecting), "delayed");
  assert.equal(outageForSite(collection, { ...site, id: "west" }), null);
  assert.equal(outageForSite([], site), null);
  assert.deepEqual(outageForSite([{ site, lastConfirmedAt: null }], site), { site, lastConfirmedAt: null });
});
