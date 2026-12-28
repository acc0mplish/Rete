import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canReadAssetException, readAssetException, type AssetExceptionProps,
} from "../../src/components/management/assetException.ts";
import type {
  EnrollmentException, EnrollmentExceptionResult, Inventory, InventoryError, ManagementSession,
} from "../../src/components/management/contracts.ts";

type ReadException = NonNullable<Inventory["enrollmentException"]>;

const id = "planned-1";
const siteId = "서울";
const changedAt = "2026-12-28T00:00:00.001Z";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "scope",
  syncedAt: changedAt,
  scope: { sites: [{ id: siteId, label: "본사" }, { id: "부산", label: "지사" }], groups: [], os: [] },
  enrollmentExceptionSupported: true,
};
const configured: EnrollmentException = {
  id, siteId, scopeRevision: session.scopeRevision, revision: "a".repeat(64),
  reason: "network", retry: "ready", ownerId: "admin_1", changedAt,
};
const unset: EnrollmentException = {
  ...configured, reason: null, retry: null, ownerId: null, changedAt: null,
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { status: 403, code: "forbidden" } as const;

function fixture(enrollmentException: ReadException) {
  const accessErrors: InventoryError[] = [];
  const props: AssetExceptionProps = {
    inventory: { enrollmentException },
    session,
    id,
    record: { kind: "planned", siteId, name: "설치 예정" },
    onAccessError: error => accessErrors.push(error),
  };
  return { props, accessErrors };
}

test("requires support, an admin with organization permission, and a scoped planned asset", async t => {
  const read = t.mock.fn<ReadException>(async () => ({ ok: true, data: configured }));
  const { props, accessErrors } = fixture(read);
  const { enrollmentExceptionSupported: _support, ...unsupported } = session;
  const cases: Record<string, Partial<AssetExceptionProps>> = {
    unsupported: { session: unsupported },
    "missing API": { inventory: {} },
    viewer: { session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    "missing organization permission": {
      session: { ...session, permissions: { ...session.permissions, organization: false } },
    },
    "out-of-scope site": { record: { kind: "planned", siteId: "대전", name: "설치 예정" } },
    "missing record": { record: null },
    "active record": {
      record: {
        kind: "active", siteId, name: "설치 완료", generation: 1, lastReportAt: null,
        suspended: false, collectionOutage: false, event: "registered", recordedAt: changedAt,
      },
    },
    "retired record": { record: { kind: "retired", siteId, generation: 1, retiredAt: changedAt } },
    "empty ID": { id: "" },
    "path traversal": { id: "../planned-1" },
    "trailing newline": { id: "planned-1\n" },
    "oversized ID": { id: "a".repeat(65) },
  };

  assert.equal(canReadAssetException(props), true);
  for (const [label, changes] of Object.entries(cases)) {
    const blocked = { ...props, ...changes };
    assert.equal(canReadAssetException(blocked), false, label);
    assert.equal(await readAssetException(blocked, new AbortController().signal), null, label);
  }
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(accessErrors, []);
});

for (const [label, data] of [["configured", configured], ["unset", unset]] as const) {
  test(`reads ${label} exceptions through the scoped GET operation`, async t => {
    const read = t.mock.fn<ReadException>(async () => ({ ok: true, data }));
    const { props, accessErrors } = fixture(read);
    const { signal } = new AbortController();

    assert.deepEqual(await readAssetException(props, signal), { ok: true, data });
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual(read.mock.calls[0].arguments, [id, null, { scopeRevision: session.scopeRevision, signal }]);
    assert.equal(read.mock.calls[0].arguments[2].signal, signal);
    assert.deepEqual(accessErrors, []);
  });
}

const invalidResponses = {
  "another asset": { ...configured, id: "planned-2" },
  "another in-scope site": { ...configured, siteId: "부산" },
  "invalid revision": { ...configured, revision: "invalid" },
  "incomplete exception": { ...configured, retry: null },
  "invalid change time": { ...configured, changedAt: "yesterday" },
  "unexpected operational note": { ...configured, note: "private note" },
};

for (const [label, data] of Object.entries(invalidResponses)) {
  test(`discards a successful response with ${label}`, async () => {
    const { props, accessErrors } = fixture(async () => ({ ok: true, data }));
    assert.deepEqual(await readAssetException(props, new AbortController().signal), unavailable);
    assert.deepEqual(accessErrors, []);
  });
}

test("reports a response scope revision mismatch as forbidden and discards the data", async () => {
  const { props, accessErrors } = fixture(async () => ({
    ok: true, data: { ...configured, scopeRevision: "stale" },
  }));
  assert.equal(await readAssetException(props, new AbortController().signal), null);
  assert.deepEqual(accessErrors, [forbidden]);
});

test("preserves not-found and normalizes other inventory errors", async () => {
  const notFound = { ok: false, error: { status: 404, code: "not-found" } } as const;
  const stale = { ok: false, error: { status: 409, code: "stale-enrollment-exception" } } as const;
  const detail = { ok: false, error: { status: 503, code: "unavailable", policyMismatch: true } } as const;
  for (const [response, expected] of [[notFound, notFound], [stale, unavailable], [detail, unavailable]] as const) {
    const { props, accessErrors } = fixture(async () => response);
    assert.deepEqual(await readAssetException(props, new AbortController().signal), expected);
    assert.deepEqual(accessErrors, []);
  }
});

test("normalizes adapter exceptions without returning diagnostic text", async () => {
  const { props, accessErrors } = fixture(async () => { throw new Error("private diagnostic"); });
  assert.deepEqual(await readAssetException(props, new AbortController().signal), unavailable);
  assert.deepEqual(accessErrors, []);
});

test("skips an already cancelled read", async t => {
  const read = t.mock.fn<ReadException>(async () => ({ ok: true, data: configured }));
  const { props, accessErrors } = fixture(read);
  const controller = new AbortController();
  controller.abort();

  assert.equal(await readAssetException(props, controller.signal), null);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(accessErrors, []);
});

const accessFailures = [
  { status: 401, code: "unauthenticated" },
  { status: 403, code: "no-membership" },
] as const satisfies readonly InventoryError[];

for (const error of accessFailures) {
  test(`reports HTTP ${error.status} and returns no result`, async () => {
    const { props, accessErrors } = fixture(async () => ({ ok: false, error }));
    assert.equal(await readAssetException(props, new AbortController().signal), null);
    assert.deepEqual(accessErrors, [error]);
  });
}

const delayedSuccess = { ok: true, data: configured } as const;
const lateOutcomes = [
  { label: "successful data", response: delayedSuccess, errors: [] },
  ...accessFailures.map(error => ({
    label: `HTTP ${error.status}`, response: { ok: false, error } as const, errors: [error],
  })),
];

for (const { label, response, errors } of lateOutcomes) {
  test(`handles ${label} arriving after cancellation`, async t => {
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<EnrollmentExceptionResult>();
    const read = t.mock.fn<ReadException>(() => promise);
    const { props, accessErrors } = fixture(read);

    const pending = readAssetException(props, controller.signal);
    assert.equal(read.mock.callCount(), 1);
    controller.abort();
    resolve(response);

    assert.equal(await pending, null);
    assert.deepEqual(accessErrors, errors);
  });
}
