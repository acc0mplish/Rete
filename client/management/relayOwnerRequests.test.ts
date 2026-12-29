import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { inventory } from "./inventory.ts";

const base = "/api/management";
const scopeRevision = "scope";
const revision = "a".repeat(64);
const current = "b".repeat(64);
const changed = "c".repeat(64);
const final = "d".repeat(64);
const target = { pool: 9, revision };
const request = { scopeRevision, signal: new AbortController().signal };
const command = { ...target, assignmentRevision: current, ownerId: "admin_1" };
const unassign = { ...target, assignmentRevision: changed, ownerId: null };
const initial = {
  scopeRevision, ...target, assignmentRevision: current, affected: 21,
  unassigned: 0, orphaned: 0, owners: [{ id: "admin_1", count: 21 }],
};
const owned = { ...initial, assignmentRevision: changed };
const cleared = { ...owned, assignmentRevision: final, unassigned: 21, owners: [] };
const success = (data: unknown) => ({ ok: true, data });
const invalid = { ok: false, error: { status: 400, code: "invalid-query" } };

function mockFetch(t: TestContext) {
  let next: () => Response = () => { throw new Error("Unexpected request"); };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => next());
  return {
    fetch,
    reply(body: unknown, status = 200) {
      next = () => Response.json(body, { status });
    },
  };
}

test("relay owner requests send exact scoped GET and POST once with no extra fetch", async t => {
  const { fetch, reply } = mockFetch(t);
  reply(initial);
  assert.deepEqual(await inventory.getRelayOwners!(target, request), success(initial));
  reply(owned);
  assert.deepEqual(await inventory.assignRelayOwner!(command, request), success(owned));
  reply(cleared);
  assert.deepEqual(await inventory.assignRelayOwner!(unassign, request), success(cleared));
  assert.equal(fetch.mock.callCount(), 3);
  for (const [index, { arguments: [url, init] }] of fetch.mock.calls.entries()) {
    const write = index > 0;
    const [resource, search] = url.split("?");
    assert.ok(resource.startsWith(base + "/"));
    if (write) {
      assert.equal(search, undefined);
    } else {
      const params = new URLSearchParams(search);
      assert.equal([...params].length, 2);
      assert.deepEqual(Object.fromEntries(params), { pool: String(target.pool), revision });
    }
    const { headers, body, ...options } = init;
    if (write) {
      assert.equal(typeof body, "string");
      const parsed = JSON.parse(body as string);
      assert.deepEqual(parsed, index === 1 ? command : unassign);
      assert.deepEqual(Object.keys(parsed).sort(), ["assignmentRevision", "ownerId", "pool", "revision"]);
      if (index === 2) assert.equal(Object.hasOwn(parsed, "ownerId"), true);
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

test("relay owner requests reject invalid owner IDs, targets and keys before fetch", async t => {
  const { fetch } = mockFetch(t);
  const read = inventory.getRelayOwners!;
  const assign = inventory.assignRelayOwner!;
  for (const ownerId of ["", "bad id", "admin/1", "관리자", "a".repeat(65), "a\n", 7, undefined]) {
    const input = { ...command, ownerId } as unknown as typeof command;
    assert.deepEqual(await assign(input, request), invalid, String(ownerId));
  }
  for (const input of [
    { ...target, pool: 0 }, { ...target, pool: 65_536 }, { ...target, pool: 1.5 },
    { ...target, revision: "A".repeat(64) }, { ...target, revision: "a".repeat(63) },
    { ...target, revision: revision + "\n" }, { ...target, extra: true },
  ]) {
    assert.deepEqual(await read(input as unknown as typeof target, request), invalid, JSON.stringify(input));
  }
  for (const input of [
    { ...command, assignmentRevision: "B".repeat(64) },
    { ...command, assignmentRevision: "b".repeat(63) },
    { ...command, assignmentRevision: current + "\n" },
    { ...command, pool: 0 }, { ...command, revision: revision.toUpperCase() },
    { pool: command.pool, revision: command.revision, assignmentRevision: current },
    { ...command, ownerId: undefined }, { ...command, note: "private" },
    { ...unassign, ownerId: undefined },
  ]) {
    assert.deepEqual(await assign(input as unknown as typeof command, request), invalid, JSON.stringify(input));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("relay owner requests propagate signals and discard canceled responses without retry", async t => {
  const { fetch } = mockFetch(t);
  const read = (options = request) => inventory.getRelayOwners!(target, options);
  const write = (options = request) => inventory.assignRelayOwner!(command, options);
  const aborted = new AbortController();
  aborted.abort();
  for (const run of [read, write] as const) {
    await assert.rejects(run({ ...request, signal: aborted.signal }), { name: "AbortError" });
  }
  assert.equal(fetch.mock.callCount(), 0);
  for (const [run, data] of [[read, initial], [write, owned]] as const) {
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
