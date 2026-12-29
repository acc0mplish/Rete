import assert from "node:assert/strict";
import { test } from "node:test";
import { exceptionDelta } from "../../src/components/management/assetException.ts";
import type { EnrollmentException } from "../../src/components/management/contracts.ts";

const unset: EnrollmentException = {
  id: "planned-1",
  siteId: "seoul",
  scopeRevision: "scope-1",
  revision: "a".repeat(64),
  ownerId: null,
  reason: null,
  retry: null,
  changedAt: null,
};

const configured: EnrollmentException = {
  ...unset,
  revision: "b".repeat(64),
  ownerId: "operator-1",
  reason: "identity",
  retry: "blocked",
  changedAt: "2026-12-28T00:00:00.000Z",
};

const noChanges = {
  ownerChanged: false,
  reasonChanged: false,
  retryChanged: false,
  timeChanged: false,
};

test("exception delta requires a prior response and ignores revision-only changes", () => {
  assert.equal(exceptionDelta(undefined, configured), null);
  const same = { kind: "same", ...noChanges };
  assert.deepEqual(exceptionDelta(unset, { ...unset }), same);
  assert.deepEqual(exceptionDelta(configured, { ...configured }), same);
  assert.deepEqual(exceptionDelta(configured, { ...configured, revision: "c".repeat(64) }), same);
});

test("exception delta distinguishes setting from clearing an exception", () => {
  const changes = { ownerChanged: true, reasonChanged: true, retryChanged: true, timeChanged: true };
  assert.deepEqual(exceptionDelta(unset, configured), { kind: "set", ...changes });
  assert.deepEqual(exceptionDelta(configured, unset), { kind: "cleared", ...changes });
});

const fieldChanges = [
  ["ownerChanged", { ownerId: "operator-2" }],
  ["reasonChanged", { reason: "network" }],
  ["retryChanged", { retry: "ready" }],
  ["timeChanged", { changedAt: "2026-12-29T00:00:00.000Z" }],
] as const;

for (const [flag, patch] of fieldChanges) {
  test(`exception delta sets only ${flag} for an isolated field change`, () => {
    const current = { ...configured, revision: "c".repeat(64), ...patch };
    assert.deepEqual(exceptionDelta(configured, current), { kind: "changed", ...noChanges, [flag]: true });
  });
}

test("exception delta requires matching device, site, and scope", () => {
  for (const patch of [{ id: "planned-2" }, { siteId: "busan" }, { scopeRevision: "scope-2" }]) {
    assert.equal(exceptionDelta(configured, { ...configured, ...patch }), null, JSON.stringify(patch));
  }
});

test("exception delta validates both responses", () => {
  const invalidFields = {
    revision: "invalid",
    siteId: " ",
    scopeRevision: "",
    reason: "unknown",
    retry: null,
    ownerId: null,
    changedAt: "2026-02-30T00:00:00.000Z",
    unexpected: true,
  };
  for (const [field, value] of Object.entries(invalidFields)) {
    const invalid = { ...configured, [field]: value };
    assert.equal(exceptionDelta(invalid, configured), null, `invalid previous ${field}`);
    assert.equal(exceptionDelta(configured, invalid), null, `invalid current ${field}`);
  }
});

test("exception delta rejects matching IDs with an invalid format or type", () => {
  const coercibleId = [configured.id];
  for (const id of ["", "planned/1", "a".repeat(65), coercibleId]) {
    const previous = { ...configured, id } as EnrollmentException;
    const current = { ...previous, reason: "network" } as EnrollmentException;
    assert.equal(exceptionDelta(previous, current), null, JSON.stringify(id));
  }
});

test("exception delta leaves both inputs intact and returns only change flags", () => {
  const previous = Object.freeze({ ...configured });
  const current = Object.freeze({
    ...configured,
    revision: "c".repeat(64),
    ownerId: "operator-2",
    reason: "network",
    retry: "ready",
    changedAt: "2026-12-29T00:00:00.000Z",
  } as const);
  const previousSnapshot = { ...previous };
  const currentSnapshot = { ...current };

  assert.deepEqual(exceptionDelta(previous, current), {
    kind: "changed",
    ownerChanged: true,
    reasonChanged: true,
    retryChanged: true,
    timeChanged: true,
  });
  assert.deepEqual(previous, previousSnapshot);
  assert.deepEqual(current, currentSnapshot);
});
