import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  EnrollmentCode, EnrollmentCodeResult, EnrollmentProof, EnrollmentReview,
  InventoryError, ManagementSession, OnboardingItem,
} from "../../src/components/management/contracts.ts";
import {
  createEnrollmentCodeIssue, enrollmentCodeRequest, enrollmentCodeWindow,
} from "../../src/components/management/useOnboardingQueue.ts";
import type { EnrollmentCodeState, OnboardingReader } from "../../src/components/management/useOnboardingQueue.ts";

const verifiedAt = "2026-12-27T00:00:00.000Z";
const sessionRevision = "a".repeat(32);
const data: EnrollmentCode = {
  id: "planned", organizationId: "org", siteId: "site", revision: "a".repeat(64), verifiedAt,
  issuedAt: "2026-12-27T00:01:00.000Z", expiresAt: "2026-12-27T00:11:00.000Z",
  code: "0".repeat(32),
};
const review: EnrollmentReview = {
  id: data.id, organizationId: data.organizationId, siteId: data.siteId, revision: data.revision,
  spkiSha256: "b".repeat(64), state: "approved", changedAt: verifiedAt, actor: "admin",
};
const proof: EnrollmentProof = {
  id: data.id, organizationId: data.organizationId, siteId: data.siteId, revision: data.revision,
  state: "verified", verifiedAt, nonce: null, expiresAt: null,
};
const row: OnboardingItem = {
  id: data.id, siteId: data.siteId, name: "합성 자산", generation: null, stage: "planned", collectionOutage: false,
};
const session: ManagementSession = {
  organization: { id: data.organizationId, label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { clients: false, organization: true },
  scope: { sites: [{ id: data.siteId, label: "사업장" }], groups: [], os: [] },
  scopeRevision: "scope", syncedAt: verifiedAt,
  enrollmentReviewSupported: true, enrollmentProofSupported: true, enrollmentCodeSupported: true,
};

function setup(
  reply: () => Promise<EnrollmentCodeResult> = async () => ({ ok: true, data }),
  now = Date.parse(data.issuedAt),
  active: { revision: string | undefined } = { revision: sessionRevision },
) {
  const states: EnrollmentCodeState[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const errors: InventoryError[] = [];
  const inventory: OnboardingReader = {
    enrollmentReview: async () => assert.fail("unexpected approval request"),
    enrollmentProof: async () => assert.fail("unexpected proof request"),
    issueEnrollmentCode: async (id, body, options) => {
      assert.equal(id, row.id);
      assert.deepEqual(body, { revision: review.revision, verifiedAt });
      assert.equal(options.scopeRevision, session.scopeRevision);
      assert.equal(options.sessionRevision, active.revision);
      signals.push(options.signal);
      return reply();
    },
  };
  const request = createEnrollmentCodeIssue(
    inventory, session, row, review, proof, state => states.push(state), error => errors.push(error), () => now,
    active.revision,
  );
  return { request, inventory, states, signals, errors };
}

test("issue availability requires a supported administrator and the current verified binding", () => {
  const { inventory } = setup();
  assert.ok(enrollmentCodeRequest(inventory, session, row, review, proof));
  for (const account of [
    { ...session, enrollmentCodeSupported: undefined },
    { ...session, principal: { ...session.principal, role: "viewer" } },
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, scope: { ...session.scope, sites: [] } },
  ]) assert.equal(enrollmentCodeRequest(inventory, account, row, review, proof), null);
  assert.equal(enrollmentCodeRequest({ ...inventory, issueEnrollmentCode: undefined }, session, row, review, proof), null);
  assert.equal(enrollmentCodeRequest(inventory, session, row, { ...review, state: "revoked" }, proof), null);
  for (const candidate of [
    { ...proof, organizationId: "other" }, { ...proof, siteId: "other" }, { ...proof, id: "other" },
    { ...proof, revision: "c".repeat(64) }, { ...proof, verifiedAt: "2026-02-30T00:00:00.000Z" },
    { ...proof, state: "pending" } as const,
  ]) assert.equal(enrollmentCodeRequest(inventory, session, row, review, candidate), null);
});

test("proof age includes zero and excludes future timestamps and the ten-minute boundary", async () => {
  const start = Date.parse(verifiedAt);
  for (const [offset, allowed] of [[-1, false], [0, true], [599_999, true], [600_000, false]] as const) {
    assert.equal(enrollmentCodeWindow(verifiedAt, start + offset), allowed);
    const { request, signals } = setup(undefined, start + offset);
    await request.issue();
    assert.equal(signals.length, Number(allowed));
  }
});

test("missing or invalid session revisions cannot issue a code", async () => {
  for (const revision of [undefined, "", "A".repeat(32), "a".repeat(32) + "\n"]) {
    const { request, signals, states } = setup(undefined, undefined, { revision });
    await request.issue();
    assert.deepEqual(signals, []);
    assert.deepEqual(states, []);
  }
});

test("only one explicit submission displays a binding-matched code and hiding clears it", async () => {
  const deferred = Promise.withResolvers<EnrollmentCodeResult>();
  const { request, signals, states } = setup(() => deferred.promise);
  assert.equal(signals.length, 0);
  const flight = request.issue();
  await request.issue();
  deferred.resolve({ ok: true, data });
  await flight;
  const shown = states.at(-1);
  assert.equal(shown?.kind, "visible");
  assert.ok(shown?.kind === "visible" && shown.data.code === data.code, "expected the issued value");
  request.hide();
  await request.issue();
  assert.deepEqual(states.map(state => state.kind), ["issuing", "visible", "cleared"]);
  assert.equal(states.at(-1)?.kind, "cleared");
  assert.equal(signals.length, 1);
});

test("closing or hiding during issuance suppresses the response even if abort is ignored", async () => {
  for (const action of ["close", "hide"] as const) {
    const deferred = Promise.withResolvers<EnrollmentCodeResult>();
    const { request, signals, states } = setup(() => deferred.promise);
    const flight = request.issue();
    request[action]();
    assert.equal(signals[0]?.aborted, true);
    deferred.resolve({ ok: true, data });
    await flight;
    await request.issue();
    assert.equal(signals.length, 1);
    assert.equal(states.some(state => state.kind === "visible"), false);
  }
});

test("binding mismatches and unusable response times never publish a value", async () => {
  for (const candidate of [
    { ...data, id: "other" }, { ...data, organizationId: "other" }, { ...data, siteId: "other" },
    { ...data, revision: "c".repeat(64) }, { ...data, verifiedAt: data.issuedAt },
    { ...data, expiresAt: data.issuedAt }, { ...data, issuedAt: data.expiresAt },
  ]) {
    const { request, states } = setup(async () => ({ ok: true, data: candidate }));
    await request.issue();
    assert.deepEqual(states.map(state => state.kind), ["issuing", "failed"]);
  }
});

test("409 after reentry, invalid requests and lost responses require fresh proof", async () => {
  for (const reply of [
    async () => ({ ok: false, error: { status: 409, code: "stale-enrollment-code" } }) as const,
    async () => ({ ok: false, error: { status: 400, code: "invalid-enrollment-code" } }) as const,
    async () => { throw new Error("response lost"); },
  ]) {
    const { request, states, signals } = setup(reply);
    await request.issue();
    await request.issue();
    assert.deepEqual(states.map(state => state.kind), ["issuing", "failed"]);
    assert.equal(signals.length, 1);
  }
});

test("access errors propagate through the existing session handler", async () => {
  const error = { status: 403, code: "forbidden" } as const;
  const { request, errors, states } = setup(async () => ({ ok: false, error }));
  await request.issue();
  assert.deepEqual(errors, [error]);
  assert.deepEqual(states.map(state => state.kind), ["issuing", "failed"]);
});

test("retired issuance still reports access errors to its session handler", async () => {
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    const deferred = Promise.withResolvers<EnrollmentCodeResult>();
    const { request, errors, states } = setup(() => deferred.promise);
    const flight = request.issue();
    request.close();
    deferred.resolve({ ok: false, error });
    await flight;
    assert.deepEqual(errors, [error]);
    assert.deepEqual(states.map(state => state.kind), ["issuing"]);
  }
});

test("stale session stays blocked and requires a reload and review", async () => {
  const error = { status: 409, code: "stale-session" } as const;
  const { request, errors, states, signals } = setup(async () => ({ ok: false, error }));
  await request.issue();
  request.hide();
  await request.issue();
  assert.deepEqual(states.map(state => state.kind), ["issuing", "stale-session"]);
  assert.deepEqual(errors, []);
  assert.equal(signals.length, 1);
});
