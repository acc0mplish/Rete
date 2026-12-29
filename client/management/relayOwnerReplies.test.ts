import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  RelayNoticeRequest, RelayNoticeResult, RelayNoticeTarget,
} from "../src/components/management/relayNoticeTypes.ts";
import { inventory } from "./inventory.ts";

const target = { pool: 9, revision: "af".repeat(32) };
const request = { scopeRevision: "scope", signal: new AbortController().signal };
const summary = {
  ...target, scopeRevision: request.scopeRevision, assignmentRevision: "ab".repeat(32),
  affected: 21, unassigned: 2, orphaned: 1, owners: [{ id: "Z", count: 8 }, { id: "a", count: 10 }],
};
const command = { ...target, assignmentRevision: summary.assignmentRevision, ownerId: "a" };
const assigned = {
  ...summary, assignmentRevision: "bc".repeat(32),
  unassigned: 0, orphaned: 0, owners: [{ id: command.ownerId, count: 21 }],
};
const cleared = { ...assigned, unassigned: 21, owners: [] };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const max = Number.MAX_SAFE_INTEGER;

// Local signatures let Phase A reach an assertion even before the product types exist.
const adapter = inventory as {
  getRelayOwners?(target: RelayNoticeTarget, request: RelayNoticeRequest): Promise<RelayNoticeResult<unknown>>;
  assignRelayOwner?(input: Omit<typeof command, "ownerId"> & { ownerId: string | null },
    request: RelayNoticeRequest): Promise<RelayNoticeResult<unknown>>;
};

function read() {
  assert.ok(adapter.getRelayOwners, "inventory exposes getRelayOwners");
  return adapter.getRelayOwners(target, request);
}

function write(ownerId: string | null = command.ownerId) {
  assert.ok(adapter.assignRelayOwner, "inventory exposes assignRelayOwner");
  return adapter.assignRelayOwner({ ...command, ownerId }, request);
}

test("relay owner reply accepts ASCII ordering, boundary IDs and safe counts", async t => {
  let body = summary;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await read(), { ok: true, data: summary });
  body = {
    ...summary, affected: max, unassigned: 0, orphaned: 0,
    owners: [{ id: "-", count: 1 }, { id: "_".repeat(64), count: max - 1 }],
  };
  assert.deepEqual(await read(), { ok: true, data: body });
});

test("relay owner replies bind GET and POST to scope, pool and outage revision", async t => {
  let body: unknown = summary;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [run, valid] of [[read, summary], [write, assigned]] as const) {
    body = { ...valid, scopeRevision: "other-scope" };
    assert.deepEqual(await run(), forbidden);
    for (const change of [
      { pool: 10 }, { revision: "ef".repeat(32) }, { pool: "9" }, { revision: undefined },
      { scopeRevision: undefined }, { scopeRevision: "" }, { scopeRevision: " scope" },
      { assignmentRevision: "A".repeat(64) }, { siteId: "private-site" },
    ]) {
      body = { ...valid, ...change };
      assert.deepEqual(await run(), unavailable, JSON.stringify(change));
    }
  }
});

test("relay owner preview rejects malformed schema, IDs, ordering and count arithmetic", async t => {
  let body: unknown = summary;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const withOwner = (change: Record<string, unknown>) => ({
    ...summary, owners: [{ ...summary.owners[0], ...change }, summary.owners[1]],
  });
  for (const mutated of [
    null, [], {}, { ...summary, owners: null }, { ...summary, owners: undefined },
    { ...summary, owners: [null, summary.owners[1]] },
    { ...summary, owners: [...summary.owners].reverse() },
    withOwner({ id: "a" }), withOwner({ email: "private@example.invalid" }),
    ...[undefined, "", "a/b", "é", "a\n", "a".repeat(65), 42].map(id => withOwner({ id })),
    ...[undefined, "ab", "g".repeat(64), summary.assignmentRevision + "\n"]
      .map(assignmentRevision => ({ ...summary, assignmentRevision })),
    ...[undefined, 0, -1, 1.5, "8", max + 1].map(count => withOwner({ count })),
    ...[undefined, -1, 0.5, "2", max + 1].flatMap(count => [
      { ...summary, unassigned: count }, { ...summary, orphaned: count },
    ]),
    ...[undefined, -1, 1.5, "21", max + 1, 20, 22].map(affected => ({ ...summary, affected })),
    { ...cleared, affected: 0, unassigned: 0 },
    { ...cleared, affected: max, unassigned: max, orphaned: 1 },
  ]) {
    body = mutated;
    assert.deepEqual(await read(), unavailable, JSON.stringify(body));
  }
});

test("relay owner writes reject well-formed summaries that contradict assignment or clear", async t => {
  let body: unknown = assigned;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const contradictory of [
    { ...assigned, owners: [{ id: "other", count: 21 }] },
    { ...assigned, unassigned: 1, owners: [{ id: "a", count: 20 }] },
    { ...assigned, orphaned: 1, owners: [{ id: "a", count: 20 }] },
    { ...assigned, owners: [{ id: "A", count: 1 }, { id: "a", count: 20 }] },
    cleared,
  ]) {
    body = contradictory;
    assert.deepEqual(await write(), unavailable, JSON.stringify(body));
  }
  for (const contradictory of [assigned, { ...cleared, unassigned: 20, orphaned: 1 }]) {
    body = contradictory;
    assert.deepEqual(await write(null), unavailable, JSON.stringify(body));
  }
});

test("relay owner inventory treats unreadable success bodies as unavailable", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("{", { status: 200 }));
  assert.deepEqual(await read(), unavailable);
  assert.deepEqual(await write(), unavailable);
});
