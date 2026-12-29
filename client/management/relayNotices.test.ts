import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { inventory } from "./inventory.ts";

const path = "/api/management/relay-notices";
const scopeRevision = "scope";
const revision = "af".repeat(32);
const asOf = "2026-12-29T12:00:00.000Z";
const lastFailureAt = "2026-12-29T11:59:59.999Z";
const target = { pool: 9, revision };
const query = { ...target, offset: 0 };
const request = { scopeRevision, signal: new AbortController().signal };
const states = ["failed", "confirming", "unknown", "outage", "suspended"];
const items = Array.from({ length: 21 }, (_, index) => ({
  id: index === 0 ? "Z" : `a${String(index).padStart(2, "0")}`,
  siteId: "site-1", generation: index + 1, state: states[index % states.length],
  lastFailureAt, acknowledged: index > 0 && index < 20,
}));
const row = { ...target, affected: 21, unread: 2, lastFailureAt };
const summary = { scopeRevision, asOf, items: [row] };
const page = { scopeRevision, asOf, ...query, affected: 21, unread: 2, items: items.slice(0, 20) };
const tail = { ...page, offset: 20, items: items.slice(20) };
const ack = { scopeRevision, ...target, affected: 21, acknowledged: true };
const read = (options = request) => inventory.getRelayNotices!(options);
const devices = (input = query, options = request) => inventory.getRelayNoticeDevices!(input, options);
const acknowledge = (input = target, options = request) => inventory.ackRelayNotice!(input, options);
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });
const success = (data: unknown) => ({ ok: true, data });
const unavailable = failure(503, "unavailable");
const max = Number.MAX_SAFE_INTEGER;
const badPositive = [undefined, 0, -1, 1.5, "21", max + 1];
const badPool = [...badPositive, 65_536];
const badRevision = [undefined, "A".repeat(64), "a".repeat(63), "g".repeat(64), revision + "\n"];
const badTime = [undefined, "2026-02-30T12:00:00.000Z", "2026-12-29T12:00:00Z",
  "2026-12-29T12:00:00.000+00:00"];
const future = "2026-12-29T12:00:00.001Z";

function mockReplies(t: TestContext) {
  let next: () => Response = () => { throw new Error("Unexpected request"); };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => next());
  return {
    fetch,
    reply(body: unknown, status = 200) {
      next = () => Response.json(body, { status });
    },
  };
}

test("relay notices send scoped requests and return whole-group counts on both pages", async t => {
  const { fetch, reply } = mockReplies(t);
  const bounds = { ...summary, items: [
    { ...row, pool: 1, affected: 1, unread: 0 },
    { ...row, pool: 65_535, affected: max, unread: max, lastFailureAt: asOf },
  ] };
  for (const data of [{ ...summary, items: [] }, bounds]) {
    reply(data);
    assert.deepEqual(await read(), success(data));
  }
  for (const data of [page, tail]) {
    reply(data);
    assert.deepEqual(await devices({ ...target, offset: data.offset }), success(data));
  }
  reply(ack);
  assert.deepEqual(await acknowledge(), success(ack));
  assert.deepEqual(await acknowledge(), success(ack));
  assert.equal(fetch.mock.callCount(), 6);
  for (const [index, { arguments: [url, init] }] of fetch.mock.calls.entries()) {
    const detail = index === 2 || index === 3;
    const write = index >= 4;
    const [resource, search] = url.split("?");
    assert.equal(resource, path);
    if (detail) {
      const params = new URLSearchParams(search);
      assert.equal([...params].length, 3);
      assert.deepEqual(Object.fromEntries(params), { pool: "9", revision, offset: index === 2 ? "0" : "20" });
    } else {
      assert.equal(url, path);
    }
    const { headers, body, ...options } = init;
    if (write) {
      assert.equal(typeof body, "string");
      assert.deepEqual(JSON.parse(body as string), target);
    } else {
      assert.equal(body, undefined);
    }
    assert.deepEqual(Object.fromEntries(new Headers(headers)), {
      accept: "application/json", "x-rete-scope-revision": scopeRevision,
      ...(write ? { "content-type": "application/json" } : {}),
    });
    assert.deepEqual(options, {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal,
      ...(write ? { method: "POST", referrerPolicy: "strict-origin" } : {}),
    });
  }
});

test("relay notices reject malformed summaries and private fields", async t => {
  const { reply } = mockReplies(t);
  const withRow = (change: Record<string, unknown>) => ({ ...summary, items: [{ ...row, ...change }] });
  for (const body of [
    null, [], { ...summary, items: null }, { ...summary, scopeRevision: undefined }, { ...summary, siteId: "secret" },
    { ...summary, items: [row, row] }, { ...summary, items: [row, { ...row, pool: 1 }] },
    withRow({ id: "secret-device" }), withRow({ eventId: "private-event" }),
    ...badTime.map(asOf => ({ ...summary, asOf })),
    ...badPool.map(pool => withRow({ pool })), ...badRevision.map(revision => withRow({ revision })),
    ...badPositive.map(affected => withRow({ affected })),
    ...[undefined, -1, 1.5, "2", 22, max + 1].map(unread => withRow({ unread })),
    ...[...badTime, future].map(lastFailureAt => withRow({ lastFailureAt })),
  ]) {
    reply(body);
    assert.deepEqual(await read(), unavailable, JSON.stringify(body));
  }
});

test("relay notice pages validate offset, cardinality, ASCII order and whole-group unread bounds", async t => {
  const { reply } = mockReplies(t);
  const withDevice = (change: Record<string, unknown>) =>
    ({ ...page, items: [{ ...items[0], ...change }, ...page.items.slice(1)] });
  for (const body of [
    { ...page, pool: 10 }, { ...page, revision: "b".repeat(64) }, tail,
    { ...page, offset: 1 }, { ...page, affected: 19 }, { ...page, items },
    { ...page, items: page.items.slice(1) }, { ...page, items: [...page.items].reverse() },
    withDevice({ id: items[1].id }), withDevice({ id: "bad/id" }), withDevice({ siteId: "" }),
    { ...page, unread: undefined }, { ...page, unread: 0 }, { ...page, unread: 3 },
    { ...page, unread: -1 }, { ...page, unread: 22 }, { ...page, unread: 1.5 },
    { ...page, owner: "private-admin" }, withDevice({ eventId: "private-event" }),
    withDevice({ state: "recovered" }), withDevice({ acknowledged: 0 }),
    ...badPositive.map(generation => withDevice({ generation })),
    ...[...badTime, future].map(lastFailureAt => withDevice({ lastFailureAt })),
  ]) {
    reply(body);
    assert.deepEqual(await devices(), unavailable, JSON.stringify(body));
  }
  reply({ ...tail, affected: 20, items: [] });
  assert.deepEqual(await devices({ ...target, offset: 20 }), unavailable);
  reply({ ...page, unread: 0, items: page.items.map(item => ({ ...item, acknowledged: true })) });
  assert.deepEqual(await devices(), success({ ...page, unread: 0,
    items: page.items.map(item => ({ ...item, acknowledged: true })) }));
});

test("relay notice acknowledgment rejects extra fields and mismatched targets", async t => {
  const { reply } = mockReplies(t);
  for (const change of [{ pool: 10 }, { revision: "b".repeat(64) }, { acknowledged: false },
    { acknowledged: "true" }, { acknowledged: undefined }, { items }, { unread: 0 },
    ...badPositive.map(affected => ({ affected }))]) {
    reply({ ...ack, ...change });
    assert.deepEqual(await acknowledge(), unavailable);
  }
});

test("relay notices preserve access errors and stale reviews without retrying", async t => {
  const { fetch, reply } = mockReplies(t);
  for (const [run, data] of [[read, summary], [() => devices(), page], [() => acknowledge(), ack]] as const) {
    reply({ ...data, scopeRevision: "other-scope" });
    assert.deepEqual(await run(), failure(403, "forbidden"));
    for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"], [503, "unavailable"]] as const) {
      reply({ code, items }, status);
      assert.deepEqual(await run(), failure(status, code));
    }
  }
  reply({ code: "stale-review" }, 409);
  // One device recovered. The former second page is now out of range, but the stale revision wins.
  assert.deepEqual(await devices({ ...target, offset: 20 }), failure(409, "stale-review"));
  assert.deepEqual(await acknowledge(), failure(409, "stale-review"));
  reply({ code: "invalid-query" }, 400);
  assert.deepEqual(await devices({ ...target, offset: 20 }), failure(400, "invalid-query"));
  assert.equal(fetch.mock.callCount(), 15);
});

test("relay notices reject invalid input before fetch and discard canceled successes", async t => {
  const { fetch } = mockReplies(t);
  const invalid = failure(400, "invalid-query");
  for (const offset of [-20, 1, 20.5, max + 1]) assert.deepEqual(await devices({ ...query, offset }), invalid);
  for (const input of [{ ...target, pool: 0 }, { ...target, revision: "A".repeat(64) }]) {
    assert.deepEqual(await devices({ ...input, offset: 0 }), invalid);
    assert.deepEqual(await acknowledge(input), invalid);
  }
  for (const [run, data] of [[read, summary], [options => devices(query, options), page],
    [options => acknowledge(target, options), ack]] satisfies
    [(options: typeof request) => Promise<unknown>, unknown][]) {
    const controller = new AbortController();
    const response = Response.json(data);
    t.mock.method(response, "json", async () => {
      controller.abort();
      return data;
    });
    fetch.mock.mockImplementation(async () => response);
    const calls = fetch.mock.callCount();
    await assert.rejects(run({ ...request, signal: controller.signal }), { name: "AbortError" });
    await assert.rejects(run({ ...request, signal: controller.signal }), { name: "AbortError" });
    assert.equal(fetch.mock.callCount(), calls + 1);
  }
});
