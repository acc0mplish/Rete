import assert from "node:assert/strict";
import { test } from "node:test";
import { readAssetBatches } from "../../src/components/management/assetBatchRead.ts";
import type {
  AssetBatch, AssetRecord, Inventory, InventoryResult, ManagementSession,
} from "../../src/components/management/contracts.ts";

type GetAssetBatch = NonNullable<Inventory["getAssetBatch"]>;
type BatchResult = InventoryResult<AssetBatch>;

const times = [
  "2026-12-27T00:00:00Z", "2026-12-27T00:00:02Z", "2026-12-27T00:00:03Z",
  "2026-12-27T00:00:07Z", "2026-12-27T00:00:08Z",
];
const siteId = "서울";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  syncedAt: times[0],
  scope: { sites: [{ id: siteId, label: "본사" }], groups: [], os: [] },
  assetBatchSupported: true,
};
const active: AssetRecord = {
  kind: "active", siteId, name: "현장 기기", generation: 2, lastReportAt: null,
  suspended: false, collectionOutage: false, event: "registered", recordedAt: times[0],
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

function input(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `asset-${100 - index}`,
    expected: index % 2 === 0 ? index + 1 : null,
  }));
}

function recordFor(id: string) {
  return id.endsWith("0") ? null : active;
}

function batch(ids: readonly string[], asOf = times[0]): AssetBatch {
  return {
    scopeRevision: session.scopeRevision,
    asOf,
    items: ids.map(id => ({ id, record: recordFor(id) })),
  };
}

for (const [count, sizes] of [[1, [1]], [20, [20]], [21, [20, 1]], [100, [20, 20, 20, 20, 20]]] as const) {
  test(`reads ${count} assets sequentially in input order with per-batch timestamps`, async () => {
    const rows = input(count);
    const { signal } = new AbortController();
    const calls: { ids: readonly string[]; request: Parameters<GetAssetBatch>[1] }[] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const getAssetBatch: GetAssetBatch = async (ids, request) => {
      const callIndex = calls.length;
      calls.push({ ids, request });
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      return { ok: true, data: batch(ids, times[callIndex]) };
    };

    const result = await readAssetBatches(
      { getAssetBatch }, { ...session, assetBatchFirstReceiptSupported: true }, rows, signal,
    );

    assert.equal(peakInFlight, 1);
    assert.deepEqual(calls.map(({ ids }) => ids.length), sizes);
    assert.deepEqual(calls.flatMap(({ ids }) => ids), rows.map(({ id }) => id));
    for (const { request } of calls) {
      assert.deepEqual(request, { signal, scopeRevision: session.scopeRevision, includeFirstReceipt: true });
      assert.equal(request.signal, signal);
    }
    assert.deepEqual(result, {
      ok: true,
      data: rows.map((row, index) => ({
        ...row, record: recordFor(row.id), asOf: times[Math.floor(index / 20)],
      })),
    });
  });
}

test("omits first-receipt request option and accepts an old server response", async () => {
  const rows = [{ id: "legacy", expected: 2 }];
  const { signal } = new AbortController();
  const calls: Parameters<GetAssetBatch>[] = [];
  const getAssetBatch: GetAssetBatch = async (...args) => {
    calls.push(args);
    return { ok: true, data: batch(args[0]) };
  };

  assert.deepEqual(await readAssetBatches({ getAssetBatch }, session, rows, signal), {
    ok: true, data: [{ ...rows[0], asOf: times[0], record: active }],
  });
  assert.deepEqual(calls, [[["legacy"], { scopeRevision: session.scopeRevision, signal }]]);
});

test("rejects empty, oversized and cross-batch duplicate input before requesting", async () => {
  const rows = input(21);
  let requests = 0;
  const getAssetBatch: GetAssetBatch = async ids => {
    requests++;
    return { ok: true, data: batch(ids) };
  };
  const { signal } = new AbortController();
  for (const invalid of [[], input(101), [...rows.slice(0, 20), { ...rows[0], expected: null }]]) {
    assert.deepEqual(await readAssetBatches({ getAssetBatch }, session, invalid, signal), unavailable);
  }
  assert.equal(requests, 0);
});

test("an inventory without the batch operation returns unavailable", async () => {
  assert.deepEqual(
    await readAssetBatches({}, session, input(1), new AbortController().signal),
    unavailable,
  );
});

const requestFailures = [
  { ok: false, error: { status: 503, code: "unavailable", versionSourceMismatch: true } },
  { ok: false, error: { status: 401, code: "unauthenticated" } },
  { ok: false, error: { status: 403, code: "no-membership" } },
] as const satisfies readonly BatchResult[];

const middleFailures: readonly {
  name: string;
  reply: (ids: readonly string[]) => BatchResult;
  expected: unknown;
}[] = [
  ...requestFailures.map(failure => ({
    name: `HTTP ${failure.error.status}`, reply: () => failure, expected: failure,
  })),
  {
    name: "scope revision mismatch",
    reply: ids => ({ ok: true, data: { ...batch(ids), scopeRevision: "stale" } }),
    expected: forbidden,
  },
  {
    name: "adapter exception",
    reply: () => { throw new Error("transport failure"); },
    expected: unavailable,
  },
];

for (const failure of middleFailures) {
  test(`discards earlier results and stops after a middle-batch ${failure.name}`, async () => {
    const rows = input(41);
    const calls: (readonly string[])[] = [];
    const getAssetBatch: GetAssetBatch = async ids => {
      calls.push(ids);
      if (calls.length === 2) return failure.reply(ids);
      return { ok: true, data: batch(ids) };
    };

    assert.deepEqual(
      await readAssetBatches({ getAssetBatch }, session, rows, new AbortController().signal),
      failure.expected,
    );
    assert.deepEqual(calls.flat(), rows.slice(0, 40).map(({ id }) => id));
    assert.equal(calls.length, 2);
  });
}

const malformedItems: readonly {
  name: string;
  alter: (items: AssetBatch["items"]) => AssetBatch["items"];
}[] = [
  { name: "missing item", alter: items => items.slice(1) },
  { name: "extra item", alter: items => [...items, items[0]] },
  { name: "wrong order", alter: items => [...items].reverse() },
  { name: "wrong ID", alter: ([first, ...rest]) => [{ ...first, id: "unknown" }, ...rest] },
  {
    name: "out-of-scope site",
    alter: ([first, ...rest]) => [{ ...first, record: { ...active, siteId: "서울-다른 사업장" } }, ...rest],
  },
];

for (const { name, alter } of malformedItems) {
  test(`rejects a middle batch with ${name} and skips the remaining batch`, async () => {
    let requests = 0;
    const getAssetBatch: GetAssetBatch = async ids => {
      requests++;
      const data = batch(ids);
      return { ok: true, data: requests === 2 ? { ...data, items: alter(data.items) } : data };
    };

    assert.deepEqual(
      await readAssetBatches({ getAssetBatch }, session, input(41), new AbortController().signal),
      unavailable,
    );
    assert.equal(requests, 2);
  });
}

test("pre-aborted reads issue no requests", async () => {
  const controller = new AbortController();
  controller.abort();
  let requests = 0;
  const getAssetBatch: GetAssetBatch = async ids => {
    requests++;
    return { ok: true, data: batch(ids) };
  };
  assert.deepEqual(await readAssetBatches({ getAssetBatch }, session, input(21), controller.signal), unavailable);
  assert.equal(requests, 0);
});

for (const outcome of ["success", ...requestFailures] as const) {
  const label = outcome === "success" ? outcome : `HTTP ${outcome.error.status}`;
  test(`a cancelled middle batch stops further requests after ${label}`, async () => {
    const controller = new AbortController();
    let requests = 0;
    const getAssetBatch: GetAssetBatch = async ids => {
      requests++;
      if (requests === 2) {
        controller.abort();
        if (outcome !== "success") return outcome;
      }
      return { ok: true, data: batch(ids) };
    };

    assert.deepEqual(
      await readAssetBatches({ getAssetBatch }, session, input(41), controller.signal),
      outcome === "success" ? unavailable : outcome,
    );
    assert.equal(requests, 2);
  });
}
