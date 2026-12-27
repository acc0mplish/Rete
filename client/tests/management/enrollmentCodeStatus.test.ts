import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  EnrollmentCodeStatus, EnrollmentProof, EnrollmentReview, InventoryError, InventoryResult,
  ManagementSession, OnboardingItem,
} from "../../src/components/management/contracts.ts";
import { createEnrollmentCodeStatusRead } from "../../src/components/management/useOnboardingQueue.ts";
import type {
  EnrollmentCodeStatusState, OnboardingReader,
} from "../../src/components/management/useOnboardingQueue.ts";

const verifiedAt = "2026-12-27T00:00:00.000Z";
const binding = { id: "planned", organizationId: "org", siteId: "site", revision: "a".repeat(64) };
const data: EnrollmentCodeStatus = {
  ...binding, scopeRevision: "scope", verifiedAt, asOf: "2026-12-27T01:00:00.000Z",
  state: "none", issuedAt: null, expiresAt: null, consumedAt: null,
};
const review: EnrollmentReview = {
  ...binding, spkiSha256: "b".repeat(64), state: "approved", changedAt: verifiedAt, actor: "admin",
};
const proof: EnrollmentProof = {
  ...binding, state: "verified", verifiedAt, nonce: null, expiresAt: null,
};
const row: OnboardingItem = {
  id: binding.id, siteId: binding.siteId, name: "합성 자산", generation: null,
  stage: "planned", collectionOutage: false,
};
const session: ManagementSession = {
  organization: { id: binding.organizationId, label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { clients: false, organization: true },
  scope: { sites: [{ id: binding.siteId, label: "사업장" }], groups: [], os: [] },
  scopeRevision: data.scopeRevision, syncedAt: verifiedAt,
  enrollmentReviewSupported: true, enrollmentProofSupported: true, enrollmentCodeSupported: true,
};

type Reply = InventoryResult<EnrollmentCodeStatus>;
type Read = NonNullable<OnboardingReader["enrollmentCodeStatus"]>;

function setup(
  reply: () => Promise<Reply>, account = session, approval = review, confirmation = proof, item = row,
) {
  const calls: Parameters<Read>[] = [];
  const states: EnrollmentCodeStatusState[] = [];
  const errors: InventoryError[] = [];
  const inventory: OnboardingReader = {
    enrollmentReview: async () => assert.fail("unexpected approval request"),
    enrollmentProof: async () => assert.fail("unexpected proof request"),
    enrollmentCodeStatus: async (...args) => {
      calls.push(args);
      return reply();
    },
  };
  const request = createEnrollmentCodeStatusRead(
    inventory, account, item, approval, confirmation, state => states.push(state), error => errors.push(error),
  );
  return { request, calls, states, errors };
}

test("status requires an explicit read, including after the proof's issuance window", async () => {
  const deferred = Promise.withResolvers<Reply>();
  const { request, calls, states } = setup(() => deferred.promise);
  assert.deepEqual(calls, []);
  const flight = request.read();
  await request.read();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[0], row.id);
  assert.equal(calls[0]?.[1].scopeRevision, session.scopeRevision);
  deferred.resolve({ ok: true, data });
  await flight;
  assert.deepEqual(states, [{ kind: "loading" }, { kind: "ready", data }]);
});

test("status requires an authorized current approval and verified proof for a planned asset", async () => {
  const reply = async () => ({ ok: true, data }) as const;
  for (const { request, calls } of [
    setup(reply, { ...session, enrollmentCodeSupported: undefined }),
    setup(reply, { ...session, principal: { ...session.principal, role: "viewer" } }),
    setup(reply, { ...session, scope: { ...session.scope, sites: [] } }),
    setup(reply, session, { ...review, state: "revoked" }),
    setup(reply, session, review, { ...proof, state: "none", verifiedAt: null }),
    setup(reply, session, review, proof, { ...row, id: "other-asset" }),
  ]) {
    await request.read();
    assert.deepEqual(calls, []);
  }
});

test("status rejects mismatches with the current scope, asset, organization, site, approval, and proof", async () => {
  for (const candidate of [
    { ...data, scopeRevision: "other" }, { ...data, id: "other" }, { ...data, organizationId: "other" },
    { ...data, siteId: "other" }, { ...data, revision: "c".repeat(64) }, { ...data, verifiedAt: data.asOf },
  ]) {
    const { request, states } = setup(async () => ({ ok: true, data: candidate }));
    await request.read();
    assert.deepEqual(states.map(state => state.kind), ["loading", "failed"]);
  }
});

test("closing a status request aborts it and drops success even if the reader ignores cancellation", async () => {
  const deferred = Promise.withResolvers<Reply>();
  const { request, calls, states } = setup(() => deferred.promise);
  const flight = request.read();
  request.close();
  assert.equal(calls[0]?.[1].signal?.aborted, true);
  deferred.resolve({ ok: true, data });
  await flight;
  await request.read();
  assert.equal(calls.length, 1);
  assert.deepEqual(states, [{ kind: "loading" }]);
});

test("401 and 403 from status reads reach the session handler even after closing", async () => {
  for (const error of [{ status: 401, code: "unauthenticated" }, { status: 403, code: "forbidden" }] as const) {
    for (const close of [true, false]) {
      const deferred = Promise.withResolvers<Reply>();
      const { request, calls, states, errors } = setup(() => deferred.promise);
      const flight = request.read();
      if (close) request.close();
      deferred.resolve({ ok: false, error });
      await flight;
      await request.read();
      assert.equal(calls.length, 1);
      assert.deepEqual(errors, [error]);
      assert.deepEqual(states.map(state => state.kind), close ? ["loading"] : ["loading", "denied"]);
    }
  }
});
