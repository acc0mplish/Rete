import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "scope", signal: new AbortController().signal };
const asOf = "2026-12-29T12:00:00.000Z";
const cutoff = "2026-12-29T11:57:00.000Z";
const older = "2026-12-29T11:56:59.999Z";
const counts = {
  target: 1, previous: 1, unexpected: 1, unreported: 1, stale: 1, suspended: 1, outage: 1,
};
const statuses = Object.keys(counts) as (keyof typeof counts)[];
const empty = {
  scopeRevision: request.scopeRevision, asOf, revision: 7, offset: 0, total: 0,
  counts: { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 },
  items: [],
};
const row = { id: "A_1-0", site: "서울", generation: 2, status: "target", receivedAt: cutoff };
const page = {
  ...empty, total: 7, counts,
  items: [
    row,
    { ...row, id: "Z", status: "previous", receivedAt: asOf },
    { ...row, id: "a", status: "unexpected" },
    { ...row, id: "b", status: "unreported", receivedAt: null },
    { ...row, id: "c", status: "stale", receivedAt: older },
    { ...row, id: "d", status: "suspended", receivedAt: null },
    { ...row, id: "e".repeat(64), status: "outage", receivedAt: null },
  ],
};
const first = {
  ...empty, total: 21, counts: { ...empty.counts, target: 20, previous: 1 },
  items: Array.from({ length: 20 }, (_, i) => ({ ...row, id: `pc-${String(i).padStart(2, "0")}` })),
};
const tail = {
  ...first, offset: 20, asOf: "2026-12-29T12:00:00.001Z",
  items: [{ ...row, id: "pc-20", status: "previous", receivedAt: asOf }],
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

function read(offset = 0, options = request) {
  return inventory.getTrustRollout!(offset, options);
}

test("trust rollout uses the scoped GET endpoint and treats each page as a fresh snapshot", async t => {
  const replies = [first, tail, { ...first, revision: 8 }];
  const fetch = t.mock.method(globalThis, "fetch",
    async (_url: string, _options: RequestInit) => Response.json(replies.shift()));
  for (const [offset, data] of [[0, first], [20, tail], [0, { ...first, revision: 8 }]] as const) {
    assert.deepEqual(await read(offset), { ok: true, data });
  }
  assert.equal(fetch.mock.callCount(), 3);
  for (const [index, call] of fetch.mock.calls.entries()) {
    const [url, options] = call.arguments;
    assert.equal(url, "/api/management/trust-rollout" + (index === 1 ? "?offset=20" : ""));
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.signal, request.signal);
    assert.deepEqual(new Headers(options.headers),
      new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": request.scopeRevision }));
  }
});

test("trust rollout accepts unset, configured-empty, and all seven report states", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const data of [{ ...empty, revision: null }, empty, page]) {
    body = data;
    assert.deepEqual(await read(), { ok: true, data });
  }
});

test("trust rollout rejects duplicate raw JSON keys before the last value can hide them", async t => {
  let body: string;
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const raw = JSON.stringify(page);
  for (body of [
    raw.replace('"revision":', '"revision":0,"revision":'),
    raw.replace('"target":', '"tar\\u0067et" : 0,"target":'),
    raw.replace('"status":', '"status":"outage","st\\u0061tus":'),
  ]) {
    assert.deepEqual(JSON.parse(body), page);
    assert.deepEqual(await read(), unavailable);
  }
  body = JSON.stringify(tail).replace('"id":', '"id":"other","id":');
  assert.deepEqual(await read(20), unavailable);
});

test("trust rollout rejects invalid offsets and scope inputs before GET", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  const invalid = { ok: false, error: { status: 400, code: "invalid-query" } };
  for (const offset of [-20, 1, 20.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "20"]) {
    assert.deepEqual(await read(offset as number), invalid, String(offset));
  }
  for (const scopeRevision of ["", " ", " scope", "scope ", null, 1]) {
    assert.deepEqual(await read(0, { ...request, scopeRevision: scopeRevision as string }), invalid);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("trust rollout preserves authorization failures and cancels late successful reads", async t => {
  let controller = new AbortController();
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    response = new Response("ignored", { status });
    assert.deepEqual(await read(0, { ...request, signal: controller.signal }),
      { ok: false, error: { status, code } });
  }
  controller = new AbortController();
  response = Response.json(page);
  await assert.rejects(read(0, { ...request, signal: controller.signal }), { name: "AbortError" });
});

test("trust rollout checks scope and rejects invalid envelopes, pagination, and aggregates", async t => {
  let body: unknown = { ...page, scopeRevision: "previous-scope" };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await read(), { ok: false, error: { status: 403, code: "forbidden" } });
  const invalidNumbers = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"];
  for (const invalid of [
    null, [], { ...page, extra: true }, { ...page, scopeRevision: undefined },
    { ...page, scopeRevision: "" }, { ...page, scopeRevision: 1 },
    { ...page, asOf: "2026-12-29T12:00:00Z" }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, revision: undefined }, { ...page, revision: 0 }, { ...page, revision: null },
    ...invalidNumbers.map(revision => ({ ...page, revision })),
    ...invalidNumbers.map(total => ({ ...page, total })),
    ...invalidNumbers.map(value => ({ ...page, counts: { ...counts, target: value } })),
    ...statuses.map(status => {
      const missing = { ...counts } as Partial<typeof counts>;
      delete missing[status];
      return { ...page, counts: missing };
    }),
    { ...page, counts: { ...counts, extra: 0 } },
    { ...page, counts: { ...counts, target: 2 } },
    { ...page, counts: { ...counts, target: 0, previous: 2 } },
    { ...first, counts: { ...first.counts, target: 19, previous: 2 } },
    { ...empty, revision: null, counts: { ...empty.counts, target: 1 } },
    { ...empty, revision: null, items: [row] },
    { ...page, items: null }, { ...page, items: page.items.slice(1) },
    { ...page, items: [page.items[1], row, ...page.items.slice(2)] },
    { ...page, items: [row, { ...page.items[1], id: row.id }, ...page.items.slice(2)] },
    { ...first, items: [...first.items, tail.items[0]] },
    ...[undefined, -20, 20, "0"].map(offset => ({ ...page, offset })),
  ]) {
    body = invalid;
    assert.deepEqual(await read(), unavailable, JSON.stringify(invalid));
  }
  for (const invalid of [first, { ...tail, items: [] }, { ...tail, items: [tail.items[0], row] }]) {
    body = invalid;
    assert.deepEqual(await read(20), unavailable, JSON.stringify(invalid));
  }
});

test("trust rollout rejects the entire page for invalid rows or receive times", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const change of [
    { id: "" }, { id: "x".repeat(65) }, { id: "pc.1" }, { id: "pc\n" }, { id: "기기" },
    { site: "" }, { site: null }, { generation: 0 }, { generation: -1 }, { generation: 1.5 },
    { generation: Number.MAX_SAFE_INTEGER + 1 }, { generation: "2" }, { status: "unknown" },
    { receivedAt: undefined }, { receivedAt: null }, { receivedAt: older },
    { receivedAt: "2026-12-29T12:00:00.001Z" }, { receivedAt: "2026-12-29T11:57:00Z" },
    { receivedAt: "2026-12-29T20:57:00.000+09:00" }, { sampledAt: asOf },
  ]) {
    body = { ...page, items: [{ ...row, ...change }, ...page.items.slice(1)] };
    assert.deepEqual(await read(), unavailable, JSON.stringify(change));
  }
  for (const index of [1, 2, 4]) {
    body = { ...page, items: page.items.map((item, i) => i === index ? { ...item, receivedAt: null } : item) };
    assert.deepEqual(await read(), unavailable, page.items[index].status);
  }
});
