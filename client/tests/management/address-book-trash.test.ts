import assert from "node:assert/strict";
import test from "node:test";
import { createAddressBookRetention } from "../../../integration/management/registry/address-book-retention.mjs";
import {
  addressBookTrashRows, restoreAddressBookRecord,
  type AddressBookRestore, type AddressBookTrashSnapshot,
} from "../../management/addressBookTrash.ts";

function fixture() {
  const member = { id: "admin", subject: "admin", issuer: "fixture" };
  const scope = {
    accountInstance: "login-one", organizationId: "fixture-org", memberId: member.id,
    scopeRevision: "current", siteIds: ["west"],
  };
  const row = {
    relayId: "relay-a", code: "1234", binding: "10000000-0000-4000-8000-000000000001",
    siteId: "west", groupId: null, generation: 1, scopeEpoch: 1, editVersion: "a".repeat(64),
    organizationId: scope.organizationId, alias: "Synthetic alias", state: "active", retainUntil: 200,
    teamIds: ["team"],
  };
  const neighbor = {
    ...row, relayId: "relay-b", alias: "Other relay", binding: "10000000-0000-4000-8000-000000000002",
  };
  const grants = [
    { id: "old", organizationId: scope.organizationId, target: row },
    { id: "neighbor", organizationId: scope.organizationId, target: neighbor },
  ];
  let state = {
    organizationId: scope.organizationId, now: 100, devices: [row, neighbor], grants, revoked: new Set(),
  };
  let events: unknown[] = [];
  const book = createAddressBookRetention({
    organizationId: scope.organizationId,
    scope: () => ({ configured: member, revision: scope.scopeRevision, admin: true, allowed: new Set(scope.siteIds) }),
    members: new Map([[member.id, member]]),
    retainUntilFor: () => 200,
    retentionMs: 10,
    transact(operation: (draft: typeof state, audit: unknown[]) => unknown) {
      const draft = structuredClone(state);
      const audit = structuredClone(events);
      const result = operation(draft, audit);
      state = draft;
      events = audit;
      return result;
    },
  });
  const deleted = book.change(member, {
    action: "delete", target: row, editVersion: row.editVersion, scopeRevision: scope.scopeRevision,
  });
  const records: readonly unknown[] = book.trash(member, scope.scopeRevision);
  let snapshot: AddressBookTrashSnapshot | null = { scope, records };
  const calls: Parameters<AddressBookRestore>[0][] = [];
  const controller = new AbortController();
  const restore: AddressBookRestore = async (command, context) => {
    calls.push(command);
    assert.deepEqual(context, {
      accountInstance: scope.accountInstance, organizationId: scope.organizationId,
      memberId: scope.memberId, signal: controller.signal,
    });
    const result = book.change(member, command);
    snapshot = { scope, records: book.trash(member, scope.scopeRevision) };
    return result;
  };
  const review = addressBookTrashRows(snapshot, state.now)[0].review;
  return {
    review, scope, records, deleted, calls, controller,
    time: (now: number) => { state.now = now; },
    state: () => state,
    replace: (next: AddressBookTrashSnapshot | null) => { snapshot = next; },
    run: (callback = restore) =>
      restoreAddressBookRecord(review, () => snapshot, () => state.now, callback, controller.signal),
  };
}

test("reviewed projection restores once and retires stale grants only on its own relay", async () => {
  const f = fixture();
  assert.ok(f.state().revoked.has("old"));
  f.state().grants.push({ ...f.state().grants[0], id: "stale", target: f.deleted });
  assert.equal(await f.run(), "restored");
  assert.equal(await f.run(), "changed");
  assert.deepEqual(f.calls[0], {
    action: "restore", scopeRevision: f.scope.scopeRevision, editVersion: f.deleted.editVersion,
    target: {
      relayId: f.deleted.relayId, code: f.deleted.code, binding: f.deleted.binding,
      siteId: f.deleted.siteId, groupId: null, generation: 1, scopeEpoch: 2,
    },
  });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.state().grants.map(grant => grant.id), ["neighbor"]);
  assert.deepEqual([...f.state().revoked], ["old", "stale"]);
  assert.deepEqual(f.state().devices[0].teamIds, []);
  assert.equal(f.state().devices[0].scopeEpoch, 3);
  assert.equal(f.state().devices[0].state, "active");
});

test("expiry boundary, moved scope, reinstated generation and changed revision stop dispatch", async () => {
  const f = fixture();
  f.time(f.deleted.recoverUntil);
  assert.equal(await f.run(), "expired");
  f.time(f.deleted.recoverUntil - 1);
  for (const patch of [
    { siteId: "east" }, { groupId: "c".repeat(64) }, { scopeEpoch: 3 },
    { generation: 2 }, { editVersion: "b".repeat(64) }, { relayId: "relay-b" },
  ]) {
    f.replace({ scope: f.scope, records: [{ ...f.deleted, ...patch }] });
    assert.equal(await f.run(), "changed");
  }
  for (const patch of [
    { organizationId: "other" }, { memberId: "other" }, { scopeRevision: "next" }, { siteIds: ["east"] },
    { accountInstance: "login-two" },
  ]) {
    f.replace({ scope: { ...f.scope, ...patch }, records: [f.deleted] });
    assert.equal(await f.run(), "discarded");
  }
  assert.equal(f.calls.length, 0);
});

test("only scoped, unambiguous rows receive local numbers", () => {
  const f = fixture();
  const row = { ...f.deleted, session: "session-secret", controls: "control-secret" };
  const [visible] = addressBookTrashRows({ scope: f.scope, verifiedLabels: new WeakMap([[row, row.alias]]), records: [
    row, { ...row, code: "other", siteId: "east", alias: "Hidden" },
  ] }, 100);
  assert.equal(visible.label, "복구 항목 #2");
  assert.equal(visible.expired, false);
  const [original] = addressBookTrashRows({ scope: f.scope, records: f.records }, 100);
  assert.equal(original.label, "복구 항목 #1");
  for (const field of [row.session, row.controls, row.code, row.binding]) assert.ok(!JSON.stringify(visible).includes(field));
  assert.deepEqual(addressBookTrashRows({ scope: f.scope, records: [row, { ...row, editVersion: null }] }, 100), []);
  const [expired] = addressBookTrashRows({ scope: f.scope, records: [row] }, row.recoverUntil);
  assert.equal(expired.label, visible.label);
  assert.ok(expired.expired);
});

test("a late receipt cannot update the replacement login, even for the same member", async () => {
  const f = fixture();
  let finish!: (receipt: Awaited<ReturnType<AddressBookRestore>>) => void;
  const pending = f.run(() => new Promise(resolve => { finish = resolve; }));
  f.replace({ scope: { ...f.scope, accountInstance: "login-two" }, records: [f.deleted] });
  finish({ scopeEpoch: 3, editVersion: "b".repeat(64) });
  assert.equal(await pending, "discarded");
});

for (const status of [401, 403]) {
  test(`restore ${status} denies the whole current scope even after a row update`, async () => {
    const f = fixture();
    const result = await f.run(async () => {
      f.replace({ scope: f.scope, records: [{ ...f.deleted, alias: "Updated" }] });
      throw { status };
    });
    assert.equal(result, "denied");
  });

  test(`restore ${status} cannot deny a replacement scope or survive cancellation`, async () => {
    const f = fixture();
    const result = await f.run(async () => {
      f.replace({ scope: { ...f.scope, scopeRevision: "verified-again" }, records: [f.deleted] });
      throw { status };
    });
    assert.equal(result, "discarded");
    const cancelled = fixture();
    assert.equal(await cancelled.run(async () => {
      cancelled.controller.abort();
      throw { status };
    }), "discarded");
  });
}

test("transient errors and stale or malformed receipts do not report success", async () => {
  const f = fixture();
  assert.equal(await f.run(async () => { throw new Error("secret"); }), "unavailable");
  assert.equal(await f.run(async () => { throw { status: 503 }; }), "unavailable");
  assert.equal(await f.run(async () => { throw { status: 404 }; }), "changed");
  assert.equal(await f.run(async () => { throw { status: 409 }; }), "changed");
  assert.equal(await f.run(async () => ({ scopeEpoch: 2, editVersion: "b".repeat(64) })), "unavailable");
  assert.equal(await f.run(), "restored");
});
