import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  EnrollmentProof, EnrollmentProofCommand, EnrollmentProofResult, EnrollmentReview, InventoryError,
  ManagementSession, OnboardingItem,
} from "../../src/components/management/contracts.ts";
import {
  canProveEnrollment, createEnrollmentProofRequest, enrollmentProofMessage, enrollmentProofVerification,
} from "../../src/components/management/useOnboardingQueue.ts";
import type { EnrollmentProofState, OnboardingReader } from "../../src/components/management/useOnboardingQueue.ts";

const revision = "a".repeat(64);
const sessionRevision = "d".repeat(32);
const nonce = "b".repeat(64);
const expiresAt = "2026-12-27T00:09:00.000Z";
const review: EnrollmentReview = {
  id: "planned-1", organizationId: "테스트 조직", siteId: "서울 사업장", revision,
  spkiSha256: "c".repeat(64), state: "approved", actor: "another-admin", changedAt: "2026-12-27T00:00:00.000Z",
};
const row: OnboardingItem = {
  id: review.id, siteId: review.siteId, name: "설치 자산", stage: "planned",
  generation: null, collectionOutage: false,
};
const session: ManagementSession = {
  organization: { id: review.organizationId, label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { clients: false, organization: true },
  scopeRevision: "current",
  scope: { sites: [{ id: row.siteId, label: "서울" }], groups: [], os: [] },
  syncedAt: "2026-12-27T00:00:00.000Z",
  enrollmentReviewSupported: true,
  enrollmentProofSupported: true,
};
const pending: EnrollmentProof = {
  id: review.id, organizationId: review.organizationId, siteId: review.siteId, revision,
  state: "pending", nonce, expiresAt, verifiedAt: null,
};
const none: EnrollmentProof = { ...pending, state: "none", nonce: null, expiresAt: null };
const verified: EnrollmentProof = { ...none, state: "verified", verifiedAt: "2026-12-27T00:01:00.000Z" };
const challenge = { action: "challenge", revision } as const;
const publicKey = Buffer.alloc(44).toString("base64url");
const signature = Buffer.alloc(64).toString("base64url");
const verify = { action: "verify", revision, nonce, publicKey, signature } as const;

function setup(
  reply: (body: EnrollmentProofCommand | null) => Promise<EnrollmentProofResult>,
  account = session, item = row, approval = review,
) {
  const calls: { body: EnrollmentProofCommand | null; signal?: AbortSignal; revision?: string | undefined }[] = [];
  const states: EnrollmentProofState[] = [];
  const errors: InventoryError[] = [];
  const inventory: OnboardingReader = {
    enrollmentReview: async () => assert.fail("unexpected review request"),
    enrollmentProof: async (id, body, options) => {
      assert.equal(id, item.id);
      assert.equal(options.scopeRevision, account.scopeRevision);
      if (!body) assert.equal(Object.hasOwn(options, "sessionRevision"), false);
      calls.push({ body, signal: options.signal, revision: options.sessionRevision });
      return reply(body);
    },
  };
  const request = createEnrollmentProofRequest(
    inventory, account, item, approval, state => states.push(state), error => errors.push(error), sessionRevision,
  );
  return { inventory, request, calls, states, errors };
}

test("only a supported administrator with a matching approved binding can open or query proof", async () => {
  const reply = async () => assert.fail("eligibility must not fetch");
  const { inventory } = setup(reply);
  assert.ok(canProveEnrollment(inventory, session, row, review));
  assert.equal(canProveEnrollment({ enrollmentReview: inventory.enrollmentReview }, session, row, review), false);
  const cases = [
    [{ ...session, enrollmentProofSupported: undefined }, row, review],
    [{ ...session, enrollmentReviewSupported: undefined }, row, review],
    [{ ...session, principal: { ...session.principal, role: "viewer" } }, row, review],
    [{ ...session, permissions: { ...session.permissions, organization: false } }, row, review],
    [session, row, { ...review, state: "pending" }],
    [session, row, { ...review, state: "revoked" }],
    [session, row, { ...review, revision: "invalid" }],
    [session, row, { ...review, organizationId: "다른 조직" }],
    [session, row, { ...review, siteId: "다른 사업장" }],
    [session, row, { ...review, id: "other" }],
    [session, { ...row, stage: "awaiting", generation: 1 }, review],
    [session, { ...row, siteId: "다른 사업장" }, review],
  ] as const;
  for (const [account, item, approval] of cases) {
    const blocked = setup(reply, account, item, approval);
    assert.equal(canProveEnrollment(blocked.inventory, account, item, approval), false);
    await blocked.request.query(null);
    assert.deepEqual(blocked.calls, []);
  }
});

test("signing line and verify payload contain the exact approved binding and canonical public inputs", () => {
  assert.equal(enrollmentProofMessage(pending),
    `["rete-enrollment-proof-v1","테스트 조직","서울 사업장","planned-1","${revision}","${nonce}","${expiresAt}"]`);
  assert.deepEqual(enrollmentProofVerification(pending, publicKey, signature), verify);
  assert.equal(enrollmentProofVerification(none, publicKey, signature), null);
  for (const key of [publicKey + "=", publicKey + "\n", publicKey.slice(0, -1) + "B"]) {
    assert.equal(enrollmentProofVerification(pending, key, signature), null);
  }
  assert.equal(enrollmentProofVerification(pending, publicKey, signature.slice(0, -1) + "B"), null);
});

test("rejects response binding and command mismatches", async () => {
  for (const data of [
    { ...pending, organizationId: "다른 조직" }, { ...pending, siteId: "다른 사업장" },
    { ...pending, id: "other" }, { ...pending, revision: "c".repeat(64) },
    { ...pending, expiresAt: "2026-02-30T00:00:00.000Z" }, { ...pending, verifiedAt: expiresAt },
  ]) {
    const { request, states } = setup(async () => ({ ok: true, data }));
    await request.query(null);
    assert.deepEqual(states.at(-1), { kind: "unavailable" });
  }
  const { request, states } = setup(async body => ({ ok: true, data: body ? pending : none }));
  await request.query(null);
  await request.query(challenge);
  assert.deepEqual(states.at(-1), { kind: "ready", proof: pending });
  await request.query(verify);
  assert.deepEqual(states.at(-1), { kind: "unconfirmed" });
});

test("deduplicates submissions and recovers a lost verify response with GET only", async () => {
  const response = Promise.withResolvers<EnrollmentProofResult>();
  let posted = false;
  const { request, calls, states } = setup(async body => {
    if (body?.action === "verify") {
      posted = true;
      return response.promise;
    }
    return { ok: true, data: posted ? verified : pending };
  });
  assert.deepEqual(calls, []);
  await request.query(null);
  await request.query({ ...verify, nonce: "c".repeat(64) });
  const flight = request.query(verify);
  await request.query(verify);
  await request.query(null);
  response.reject(new Error("response lost"));
  await flight;
  assert.deepEqual(states.at(-1), { kind: "unconfirmed" });
  await request.query(verify);
  await request.query(challenge);
  await request.query(null);
  assert.deepEqual(calls.map(call => call.body), [null, verify, null]);
  assert.deepEqual(states.at(-1), { kind: "ready", proof: verified });
});

test("closing aborts the active request and late results cannot update the reopened panel", async () => {
  const response = Promise.withResolvers<EnrollmentProofResult>();
  const old = setup(async body => body ? response.promise : { ok: true, data: none });
  await old.request.query(null);
  const flight = old.request.query(challenge);
  await old.request.query(challenge);
  old.request.close();
  assert.equal(old.calls.at(-1)?.signal?.aborted, true);
  const reopened = setup(async () => ({ ok: true, data: verified }));
  await reopened.request.query(null);
  response.resolve({ ok: true, data: pending });
  await flight;
  await old.request.query(null);
  assert.deepEqual(old.calls.map(call => call.body), [null, challenge]);
  assert.deepEqual(old.states.at(-1), { kind: "loading" });
  assert.deepEqual(reopened.states.at(-1), { kind: "ready", proof: verified });
});

test("access denial clears proof and blocks further requests", async () => {
  const error = { status: 403, code: "forbidden" } as const;
  const { request, calls, states, errors } = setup(async body =>
    body ? { ok: false, error } : { ok: true, data: pending });
  await request.query(null);
  await request.query(verify);
  await request.query(null);
  assert.deepEqual(calls.map(call => call.body), [null, verify]);
  assert.deepEqual(states.at(-1), { kind: "denied" });
  assert.deepEqual(errors, [error]);
});

test("missing and invalid session revisions allow GET but block challenge and verify", async () => {
  const { request, calls } = setup(async () => ({ ok: true, data: pending }));
  request.setSessionRevision(undefined);
  await request.query(null);
  for (const inactiveRevision of [undefined, "invalid"]) {
    request.setSessionRevision(inactiveRevision);
    await request.query(challenge);
    await request.query(verify);
  }
  assert.deepEqual(calls.map(call => call.body), [null]);
});

test("replacing the session revision cancels a POST and ignores its late verified result", async () => {
  const response = Promise.withResolvers<EnrollmentProofResult>();
  const { request, calls, states } = setup(async body =>
    body ? response.promise : { ok: true, data: pending });
  await request.query(null);
  const flight = request.query(verify);
  assert.equal(calls.at(-1)?.revision, sessionRevision);
  request.setSessionRevision(sessionRevision);
  assert.equal(calls.at(-1)?.signal?.aborted, false);
  assert.deepEqual(states.at(-1), { kind: "loading" });
  request.setSessionRevision("e".repeat(32));
  assert.equal(calls.at(-1)?.signal?.aborted, true);
  response.resolve({ ok: true, data: verified });
  await flight;
  assert.deepEqual(states.at(-1), { kind: "unconfirmed" });
  assert.deepEqual(calls.map(call => call.body), [null, verify]);
});

test("stale session warns separately and blocks POST even after an explicit GET", async () => {
  const { request, calls, states } = setup(async body => body
    ? { ok: false, error: { status: 409, code: "stale-session" } }
    : { ok: true, data: pending });
  await request.query(null);
  await request.query(challenge);
  assert.deepEqual(states.at(-1), { kind: "stale-session", revision: sessionRevision });
  await request.query(null);
  await request.query(verify);
  assert.deepEqual(calls.map(call => call.body), [null, challenge, null]);
  assert.equal(calls[1]?.revision, sessionRevision);
});
