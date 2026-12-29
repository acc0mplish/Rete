import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  RelayNoticeRequest, RelayNoticeResult, RelayNoticeTarget,
} from "../src/components/management/relayNoticeTypes.ts";
import { inventory } from "./inventory.ts";

type Command = RelayNoticeTarget & { assignmentRevision: string; ownerId: string | null };
type OwnerMethods = {
  getRelayOwners(target: RelayNoticeTarget, request: RelayNoticeRequest): Promise<RelayNoticeResult<unknown>>;
  assignRelayOwner(command: Command, request: RelayNoticeRequest): Promise<RelayNoticeResult<unknown>>;
};

function ownerInventory() {
  const adapter = inventory as Partial<OwnerMethods>;
  assert.equal(typeof adapter.getRelayOwners, "function", "inventory exposes getRelayOwners");
  assert.equal(typeof adapter.assignRelayOwner, "function", "inventory exposes assignRelayOwner");
  return adapter as OwnerMethods;
}

const target = { pool: 9, revision: "af".repeat(32) };
const scopeRevision = "scope";
const request = { scopeRevision, signal: new AbortController().signal };
const before = {
  ...target, scopeRevision, assignmentRevision: "ab".repeat(32),
  affected: 21, unassigned: 3, orphaned: 2, owners: [{ id: "Admin_A", count: 16 }],
};
const assigned = {
  ...before, assignmentRevision: "bc".repeat(32),
  unassigned: 0, orphaned: 0, owners: [{ id: "admin-b", count: 21 }],
};
const cleared = {
  ...assigned, assignmentRevision: "cd".repeat(32), unassigned: 21, owners: [],
};
const success = (data: unknown) => ({ ok: true, data });
const failure = (status: number, code: string) => ({ ok: false, error: { status, code } });

test("relay owner inventory reads, assigns the whole group, then clears it", async t => {
  const adapter = ownerInventory();
  const replies = [before, assigned, cleared, cleared];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const reply = replies.shift();
    if (reply === undefined) throw new Error("Unexpected request");
    if (reply === assigned || (reply === cleared && replies.length === 1)) {
      const clearing = reply === cleared;
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), {
        ...target, assignmentRevision: clearing ? assigned.assignmentRevision : before.assignmentRevision,
        ownerId: clearing ? null : "admin-b",
      });
    } else {
      assert.equal(init.method ?? "GET", "GET");
    }
    return Response.json(reply);
  });

  assert.deepEqual(await adapter.getRelayOwners(target, request), success(before));
  assert.deepEqual(await adapter.assignRelayOwner({
    ...target, assignmentRevision: before.assignmentRevision, ownerId: "admin-b",
  }, request), success(assigned));
  assert.deepEqual(await adapter.assignRelayOwner({
    ...target, assignmentRevision: assigned.assignmentRevision, ownerId: null,
  }, request), success(cleared));
  assert.deepEqual(await adapter.getRelayOwners(target, request), success(cleared));
});

test("relay owner inventory preserves HTTP denials and stale review for both operations", async t => {
  const adapter = ownerInventory();
  const command = { ...target, assignmentRevision: before.assignmentRevision, ownerId: "admin-b" };
  let status = 0;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...assigned, code: "no-membership" }, { status }));
  for (const [httpStatus, code] of [
    [401, "unauthenticated"], [403, "forbidden"], [409, "stale-review"], [503, "unavailable"],
  ] as const) {
    status = httpStatus;
    assert.deepEqual(await adapter.getRelayOwners(target, request), failure(status, code));
    assert.deepEqual(await adapter.assignRelayOwner(command, request), failure(status, code));
  }
});

test("relay owner inventory preserves late access denials after the request is abandoned", async t => {
  const adapter = ownerInventory();
  const command = { ...target, assignmentRevision: before.assignmentRevision, ownerId: "admin-b" };
  const read = (options: RelayNoticeRequest) => adapter.getRelayOwners(target, options);
  const write = (options: RelayNoticeRequest) => adapter.assignRelayOwner(command, options);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(before));

  for (const operation of [read, write]) {
    for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
      const controller = new AbortController();
      fetch.mock.mockImplementation(async () => {
        controller.abort();
        return new Response("Access denied", { status });
      });
      assert.deepEqual(await operation({ ...request, signal: controller.signal }), failure(status, code));
    }
  }
});

test("relay owner replies are checked against the target and command sent before caller mutation", async t => {
  const adapter = ownerInventory();
  const readTarget = { ...target };
  const command = { ...target, assignmentRevision: before.assignmentRevision, ownerId: "admin-b" };
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    readTarget.pool++;
    readTarget.revision = "de".repeat(32);
    return Response.json(before);
  });
  assert.deepEqual(await adapter.getRelayOwners(readTarget, request), success(before));
  fetch.mock.mockImplementation(async () => {
    command.pool++;
    command.revision = "ef".repeat(32);
    command.assignmentRevision = assigned.assignmentRevision;
    command.ownerId = "another-admin";
    return Response.json(assigned);
  });
  assert.deepEqual(await adapter.assignRelayOwner(command, request), success(assigned));
});
