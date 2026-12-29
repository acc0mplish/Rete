import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";
import {
  TRUST_ROLLOUT_STATUSES,
  type TrustRolloutPage, type TrustRolloutStatus,
} from "../src/components/management/trustRolloutTypes.ts";

const request = { scopeRevision: "scope", signal: new AbortController().signal };
const asOf = "2026-12-29T12:00:00.000Z";
const empty: TrustRolloutPage = {
  scopeRevision: request.scopeRevision, asOf, revision: 7, offset: 0, total: 0,
  counts: { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 },
  items: [],
};
const first: TrustRolloutPage = {
  ...empty, status: "target", matched: 21, total: 43,
  counts: { ...empty.counts, target: 21, previous: 22 },
  items: Array.from({ length: 20 }, (_, index) => ({
    id: `pc-${String(index).padStart(2, "0")}`,
    site: "서울", generation: 2, status: "target", receivedAt: asOf,
  })),
};
const tail: TrustRolloutPage = {
  ...first, offset: 20, items: [{ ...first.items[0], id: "pc-20" }],
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

function read(offset: number, status?: TrustRolloutStatus) {
  return inventory.getTrustRollout!(offset, { ...request, status });
}

test("trust rollout requests all seven filters and keeps undefined status absent", async t => {
  let body: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  for (const status of TRUST_ROLLOUT_STATUSES) {
    body = { ...empty, status, matched: 0 };
    assert.deepEqual(await read(0, status), { ok: true, data: body });
  }
  body = tail;
  assert.deepEqual(await read(20, "target"), { ok: true, data: tail });
  body = empty;
  assert.deepEqual(await read(0, undefined), { ok: true, data: empty });
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    ...TRUST_ROLLOUT_STATUSES.map(status => "/api/management/trust-rollout?status=" + status),
    "/api/management/trust-rollout?offset=20&status=target",
    "/api/management/trust-rollout",
  ]);
});

test("trust rollout rejects invalid runtime filters before GET", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(empty));
  for (const status of ["", "Target", "target ", "unknown", "target&status=previous", null, 1, ["target"]]) {
    assert.deepEqual(await read(0, status as TrustRolloutStatus),
      { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("trust rollout validates page bounds against matches and keeps global counts", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [offset, status, data] of [
    [0, "target", first],
    [20, "target", tail],
    [0, "outage", { ...first, status: "outage", matched: 0, items: [] }],
    [0, "outage", { ...empty, revision: null, status: "outage", matched: 0 }],
  ] as const) {
    body = data;
    assert.deepEqual(await read(offset, status), { ok: true, data });
  }
  for (const [offset, status, data] of [
    [40, "target", { ...tail, offset: 40, items: [] }],
    [20, "outage", { ...tail, status: "outage", matched: 0, items: [] }],
    [20, "outage", { ...empty, revision: null, offset: 20, status: "outage", matched: 0 }],
    [20, "target", { ...tail, items: [] }],
    [20, "target", { ...tail, items: first.items }],
  ] as const) {
    body = data;
    assert.deepEqual(await read(offset, status), unavailable);
  }
});

test("trust rollout rejects ignored filters, mismatched snapshots, and extra fields", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const { status, matched, ...unfiltered } = first;
  for (body of [
    unfiltered, { ...unfiltered, status }, { ...unfiltered, matched }, { ...first, extra: true },
    { ...first, status: "previous" }, { ...first, matched: 20 }, { ...first, matched: "21" },
    { ...first, revision: null }, { ...first, revision: 0 },
    { ...first, counts: { ...first.counts, previous: 0 } },
    { ...first, items: [{ ...first.items[0], status: "previous" }, ...first.items.slice(1)] },
  ]) {
    assert.deepEqual(await read(0, "target"), unavailable, JSON.stringify(body));
  }
  for (body of [first, { ...unfiltered, status }, { ...unfiltered, matched }]) {
    assert.deepEqual(await read(0), unavailable);
  }
  body = { ...first, scopeRevision: "other-scope" };
  assert.deepEqual(await read(0, "target"), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("trust rollout rejects duplicate filter metadata in raw JSON", async t => {
  let body: string;
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const raw = JSON.stringify(first);
  for (body of [
    raw.replace('"status":', '"status":"previous","status":'),
    raw.replace('"matched":', '"matched":0,"matched":'),
  ]) {
    assert.deepEqual(await read(0, "target"), unavailable);
  }
});
