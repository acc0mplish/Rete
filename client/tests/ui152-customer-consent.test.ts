import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  beginCustomerRequest,
  cancelCustomerRequest,
  changeCustomerTopic,
  CUSTOMER_CONSENT_LIFETIME_MS,
  CUSTOMER_PERMISSION_KEYS,
  createCustomerConsentState,
  expireCustomerConsent,
  invalidateCustomerConsent,
  isCustomerRequestExpired,
  toggleCustomerPermission,
  type CustomerPermissionKey,
} from "../src/customer/customerConsent.ts";
import {
  available as supportAvailable,
  isTicket,
  SupportTicketError,
  ticket as sendSupportTicket,
  type Ticket,
} from "../src/lib/supportTicket.ts";
import {
  acceptTicketTransition,
  canIssueConsent,
  classifyTicketReply,
  displayedConsentState,
  hasDisplayableGrant,
  hasUnconfirmedHostStop,
  hostStopEvidenceOnReset,
  hostStopStorageChange,
  hydrateHostStopEvidence,
  isAcceptedGrant,
  isConsentActive,
  isCustomerTopic,
  isHostPendingState,
  isMatchingHostStopReceipt,
  isTicketHostStopPending,
  isUnconfirmedStopHostState,
  nextHostStopEvidence,
  ownerTransition,
  requiresHostStopOnCancel,
  sameTicketSnapshot,
  shouldSendRevoke,
} from "../src/customer/ticketLifecycle.ts";

const T0 = 1_000_000;

function selected(keys: readonly CustomerPermissionKey[]) {
  let state = createCustomerConsentState();
  for (const key of keys) state = toggleCustomerPermission(state, key);
  return state;
}

test("customer consent starts empty and grants nothing", () => {
  const state = createCustomerConsentState();
  assert.deepEqual(state.permissions, {
    allowViewScreen: false,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  });
  assert.equal(state.request, null);
  assert.equal(state.nextRequestId, 1);
});

test("permission dependency keeps view for remote control and clears control without view", () => {
  let state = toggleCustomerPermission(createCustomerConsentState(), "allowMouseKeyboard");
  assert.equal(state.permissions.allowMouseKeyboard, true);
  assert.equal(state.permissions.allowViewScreen, true);
  assert.equal(state.permissions.allowFileClipboard, false);
  assert.equal(state.permissions.enablePrivacyScreen, false);

  state = toggleCustomerPermission(state, "allowViewScreen");
  assert.equal(state.permissions.allowViewScreen, false);
  assert.equal(state.permissions.allowMouseKeyboard, false);

  state = toggleCustomerPermission(state, "allowFileClipboard");
  state = toggleCustomerPermission(state, "enablePrivacyScreen");
  assert.equal(state.permissions.allowFileClipboard, true);
  assert.equal(state.permissions.enablePrivacyScreen, true);
});

test("a request draft freezes only the permissions selected for that topic", () => {
  const before = selected(["allowMouseKeyboard", "allowFileClipboard"]);
  const next = beginCustomerRequest(before, "peach", T0);

  assert.equal(before.request, null, "input state must not be mutated");
  assert.ok(next.request);
  assert.equal(next.request.id, 1);
  assert.equal(next.request.topic, "peach");
  assert.deepEqual(next.request.permissions, ["allowViewScreen", "allowMouseKeyboard", "allowFileClipboard"]);
  assert.equal(next.request.startedAt, T0);
  assert.equal(next.request.expiresAt, T0 + CUSTOMER_CONSENT_LIFETIME_MS);
  assert.equal("code" in next.request, false, "a local request draft is not a support code");
  assert.equal(next.nextRequestId, 2);

  const empty = beginCustomerRequest(createCustomerConsentState(), "apple", T0);
  assert.ok(empty.request);
  assert.deepEqual(empty.request.permissions, []);
});

test("a new request ends the previous scope and never inherits cleared permissions", () => {
  let state = selected(["allowViewScreen"]);
  state = beginCustomerRequest(state, "apple", T0);
  const first = state.request;
  assert.ok(first);
  assert.deepEqual(first.permissions, ["allowViewScreen"]);

  state = beginCustomerRequest(state, "apple", T0 + 10);
  const second = state.request;
  assert.ok(second);
  assert.notEqual(second.id, first.id);
  assert.equal(second.id, 2);
  assert.deepEqual(second.permissions, ["allowViewScreen"]);
  assert.deepEqual(first.permissions, ["allowViewScreen"], "old request snapshot is unchanged");

  state = cancelCustomerRequest(state);
  assert.equal(state.request, null);
  assert.equal(
    CUSTOMER_PERMISSION_KEYS.some((key) => state.permissions[key]),
    false,
  );

  state = beginCustomerRequest(state, "apple", T0 + 20);
  const third = state.request;
  assert.ok(third);
  assert.equal(third.id, 3);
  assert.deepEqual(third.permissions, []);
});

test("changing a permission after starting a request ends the draft instead of widening it", () => {
  let state = selected(["allowViewScreen"]);
  state = beginCustomerRequest(state, "banana", T0);
  const started = state.request;
  assert.ok(started);

  const changed = toggleCustomerPermission(state, "allowFileClipboard");
  assert.equal(changed.request, null);
  assert.equal(changed.permissions.allowViewScreen, true);
  assert.equal(changed.permissions.allowFileClipboard, true);
  assert.deepEqual(started.permissions, ["allowViewScreen"]);
  assert.equal(changed.nextRequestId, state.nextRequestId);
});

test("expiry clears permissions at the deadline and keeps the draft before it", () => {
  let state = selected(["allowViewScreen", "allowFileClipboard"]);
  state = beginCustomerRequest(state, "grape", T0, 5_000);
  assert.ok(state.request);

  assert.equal(isCustomerRequestExpired(state.request, T0), false);
  assert.equal(expireCustomerConsent(state, T0 + 4_999), state);
  assert.equal(expireCustomerConsent(state, T0 - 1), state, "clock rollback does not expire early");

  const expired = expireCustomerConsent(state, T0 + 5_000);
  assert.notEqual(expired, state);
  assert.equal(expired.request, null);
  assert.equal(
    CUSTOMER_PERMISSION_KEYS.some((key) => expired.permissions[key]),
    false,
  );
  assert.equal(expired.nextRequestId, state.nextRequestId);
  assert.equal(expireCustomerConsent(expired, T0 + 6_000), expired);
  assert.equal(isCustomerRequestExpired(null, T0), false);
});

test("cancel, topic change and leave invalidate both the draft and the selection", () => {
  let state = selected(["allowMouseKeyboard"]);
  state = beginCustomerRequest(state, "apple", T0);
  const cancelled = cancelCustomerRequest(state);
  assert.equal(cancelled.request, null);
  assert.equal(cancelled.permissions.allowViewScreen, false);
  assert.equal(cancelled.permissions.allowMouseKeyboard, false);

  const sameTopic = changeCustomerTopic(state, "apple", "apple");
  assert.equal(sameTopic, state);
  const changedTopic = changeCustomerTopic(state, "apple", "pineapple");
  assert.equal(changedTopic.request, null);
  assert.equal(changedTopic.permissions.allowViewScreen, false);
  assert.equal(changedTopic.permissions.allowMouseKeyboard, false);

  const left = invalidateCustomerConsent(state);
  assert.equal(left.request, null);
  assert.equal(left.permissions.allowViewScreen, false);
  assert.equal(invalidateCustomerConsent(left), left);

  const reentered = beginCustomerRequest(left, "apple", T0 + 1);
  assert.ok(reentered.request);
  assert.equal(reentered.request.id, 2);
  assert.deepEqual(reentered.request.permissions, []);

  const started = state.request;
  assert.ok(started);
  assert.equal(started.topic, "apple");
  assert.deepEqual(started.permissions, ["allowViewScreen", "allowMouseKeyboard"]);
});

test("request creation rejects invalid timestamps and lifetimes", () => {
  const state = createCustomerConsentState();
  assert.throws(() => beginCustomerRequest(state, "apple", Number.NaN), RangeError);
  assert.throws(() => beginCustomerRequest(state, "apple", -1), RangeError);
  assert.throws(() => beginCustomerRequest(state, "apple", 1.5), RangeError);
  assert.throws(() => beginCustomerRequest(state, "apple", T0, 0), RangeError);
  assert.throws(() => beginCustomerRequest(state, "apple", T0, Number.POSITIVE_INFINITY), RangeError);
});

test("server ticket DTO rejects unknown states and malformed host or consent fields", async () => {
  const permissions = {
    allowViewScreen: true,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  };
  const valid = {
    id: "ticket-1",
    topic: "apple",
    state: "waiting",
    version: 1,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-1",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions,
    hostState: "connected",
    hostUpdatedAt: T0,
    consentState: "granted",
  };
  const invalid: Array<[string, Record<string, unknown>]> = [
    ["unknown ticket state", { ...valid, state: "pending" }],
    ["unknown host state", { ...valid, hostState: "reconnecting" }],
    ["non-string host state", { ...valid, hostState: 1 }],
    ["unknown consent state", { ...valid, consentState: "approved" }],
    ["non-string consent state", { ...valid, consentState: true }],
    ["malformed host update timestamp", { ...valid, hostUpdatedAt: "yesterday" }],
    ["non-finite host update timestamp", { ...valid, hostUpdatedAt: Number.NaN }],
    ["malformed private code expiry", { ...valid, codeExpiresAt: "later" }],
  ];

  assert.equal(isTicket(valid), true, "a complete server DTO is accepted");
  assert.equal(
    isTicket({ ...valid, hostState: undefined, hostUpdatedAt: null, consentState: undefined }),
    true,
    "legacy servers without host/consent extensions stay accepted",
  );

  const originalFetch = globalThis.fetch;
  try {
    for (const [label, candidate] of invalid) {
      assert.equal(isTicket(candidate), false, label);
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ticket: candidate }),
      })) as unknown as typeof fetch;
      await assert.rejects(
        () => sendSupportTicket({ action: "status", key: "tab-key" }),
        (error: unknown) => error instanceof SupportTicketError && error.code === "invalid_response",
        `${label} must be rejected instead of trusted`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ticket lifecycle guards cover issue eligibility, expiry, transitions and revoke binding", () => {
  const makeTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: "ticket-1",
    topic: "apple",
    state: "assigned",
    version: 1,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-a",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions: {
      allowViewScreen: true,
      allowMouseKeyboard: false,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
    hostState: "none",
    hostUpdatedAt: T0,
    consentState: "none",
    ...overrides,
  });

  // Issue eligibility requires a live assigned/active ticket, a real owner,
  // a fresh (unexpired) snapshot and no pending stop.
  const owned = makeTicket();
  assert.equal(canIssueConsent(owned, T0, false), true);
  assert.equal(canIssueConsent({ ...owned, state: "active" }, T0, false), true);
  assert.equal(canIssueConsent({ ...owned, state: "waiting" }, T0, false), false);
  assert.equal(canIssueConsent({ ...owned, state: "cancelled" }, T0, false), false);
  assert.equal(canIssueConsent({ ...owned, ownerId: null }, T0, false), false);
  assert.equal(canIssueConsent({ ...owned, ownerId: "" }, T0, false), false);
  assert.equal(canIssueConsent(owned, owned.expiresAt, false), false);
  assert.equal(canIssueConsent(owned, T0, true), false);
  assert.equal(canIssueConsent({ ...owned, hostState: "stopping" }, T0, false), false);
  assert.equal(canIssueConsent({ ...owned, hostState: "failed" }, T0, false), false);
  assert.equal(canIssueConsent(null, T0, false), false);

  // Expired grants are displayed as expired, never granted.
  const granted = makeTicket({ state: "active", consentState: "granted" });
  assert.equal(displayedConsentState(granted, T0), "granted");
  assert.equal(isConsentActive(granted, T0), true);
  assert.equal(hasDisplayableGrant(granted, T0), true);
  assert.equal(displayedConsentState(granted, granted.expiresAt), "expired");
  assert.equal(isConsentActive(granted, granted.expiresAt), false);
  assert.equal(displayedConsentState({ ...granted, state: "expired" }, T0), "expired");
  assert.equal(displayedConsentState(makeTicket(), T0), "none");
  // A displayed grant also requires the 5-minute consent/code expiry to be
  // finite and in the future, independent of the longer ticket lifetime.
  assert.equal(displayedConsentState(granted, granted.codeExpiresAt), "expired");
  assert.equal(displayedConsentState({ ...granted, codeExpiresAt: null } as unknown as Ticket, T0), "expired");
  assert.equal(displayedConsentState({ ...granted, codeExpiresAt: Number.NaN }, T0), "expired");
  assert.equal(displayedConsentState({ ...granted, codeExpiresAt: Number.POSITIVE_INFINITY }, T0), "expired");
  assert.equal(displayedConsentState({ ...granted, expiresAt: Number.NaN }, T0), "expired");
  assert.equal(displayedConsentState({ ...granted, expiresAt: Number.POSITIVE_INFINITY }, T0), "expired");
  assert.equal(isConsentActive({ ...granted, codeExpiresAt: T0 }, T0), false);
  // A viewer flag reported by newer servers must be true; legacy omission stays valid.
  assert.equal(displayedConsentState({ ...granted, viewer: false } as unknown as Ticket, T0), "expired");
  assert.equal(isConsentActive({ ...granted, viewer: false } as unknown as Ticket, T0), false);
  assert.equal(displayedConsentState({ ...granted, viewer: true } as unknown as Ticket, T0), "granted");
  assert.equal(displayedConsentState({ ...granted, viewer: undefined } as unknown as Ticket, T0), "granted");
  // Terminal cancellation also ends the displayed grant.
  assert.equal(displayedConsentState({ ...granted, state: "cancelled" }, T0), "expired");
  assert.equal(displayedConsentState({ ...granted, codeExpiresAt: T0 + 300_000, expiresAt: T0 + 86_400_000 }, T0 + 300_001), "expired");

  // An accepted grant must stay bound to the same version/owner/topic snapshot.
  const current = makeTicket({ state: "assigned", consentState: "none" });
  const issued = makeTicket({ version: 2, consentState: "granted" });
  assert.equal(isAcceptedGrant(current, issued, T0), true);
  assert.equal(isAcceptedGrant(current, { ...issued, ownerId: "agent-b" }, T0), false);
  assert.equal(isAcceptedGrant(current, { ...issued, topic: "banana" }, T0), false);
  assert.equal(isAcceptedGrant(current, { ...issued, version: 0 }, T0), false);
  assert.equal(isAcceptedGrant(current, { ...issued, id: "ticket-2" }, T0), false);
  assert.equal(isAcceptedGrant(current, { ...issued, state: "closed" }, T0), false);
  assert.equal(isAcceptedGrant({ ...current, state: "waiting" }, issued, T0), false);
  assert.equal(isAcceptedGrant({ ...current, expiresAt: T0 - 1 }, issued, T0), false);

  // Same-ticket immutable fields and terminal monotonicity hold across versions.
  const active = makeTicket({
    state: "active",
    version: 2,
    hostState: "connected",
    hostUpdatedAt: T0,
    consentState: "granted",
  });
  assert.equal(acceptTicketTransition(active, { ...active, version: 3, state: "closed" }), true);
  assert.equal(
    acceptTicketTransition(active, { ...active, version: 3, ownerId: "agent-b" }),
    true,
  );
  assert.equal(
    acceptTicketTransition(active, { ...active, version: 3, topic: "banana" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(active, { ...active, version: 3, createdAt: T0 + 1 }),
    false,
  );
  assert.equal(
    acceptTicketTransition(active, { ...active, version: 3, expiresAt: T0 + 60_001 }),
    false,
  );
  const cancelled = makeTicket({ state: "cancelled", version: 2 });
  assert.equal(
    acceptTicketTransition(cancelled, { ...cancelled, version: 5, state: "assigned" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(cancelled, { ...cancelled, version: 5, state: "closed" }),
    true,
  );

  // Same-version host transition checks remain strict, including exact stop reassignment.
  assert.equal(
    acceptTicketTransition(active, { ...active, hostState: "starting" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(active, {
      ...active,
      hostState: "starting",
      hostUpdatedAt: T0 + 1,
    }),
    true,
  );
  const stopped = makeTicket({ state: "active", hostState: "stopped", hostUpdatedAt: T0 });
  const withoutHostAt = (ticket: Ticket): Ticket => {
    const copy = { ...ticket };
    delete copy.hostUpdatedAt;
    return copy;
  };
  // A confirmed stop is final at the same version even when the host
  // timestamp is newer, equal or absent; only a fresh higher version restarts.
  assert.equal(
    acceptTicketTransition(stopped, { ...stopped, hostState: "connected" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...stopped,
      hostState: "connected",
      hostUpdatedAt: T0 + 1,
    }),
    false,
    "a newer host timestamp cannot reopen a stopped host at the same version",
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...withoutHostAt(stopped),
      hostState: "connected",
      hostUpdatedAt: T0 + 1,
    }),
    false,
    "a stopped host stays final when the previous host time is absent",
  );
  assert.equal(
    acceptTicketTransition(stopped, { ...withoutHostAt(stopped), hostState: "connected" }),
    false,
    "an absent next host time cannot reopen a stopped host",
  );
  assert.equal(
    acceptTicketTransition(stopped, { ...stopped, hostState: "starting" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...stopped,
      hostState: "stopping",
      hostUpdatedAt: T0 + 1,
    }),
    false,
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...stopped,
      hostState: "failed",
      hostUpdatedAt: T0 + 1,
    }),
    false,
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...stopped,
      hostState: "none",
      hostUpdatedAt: T0 + 1,
    }),
    false,
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...stopped,
      hostState: "stopped",
      hostUpdatedAt: T0 + 1,
    }),
    true,
    "stopped stays stopped at the same version",
  );
  assert.equal(
    acceptTicketTransition(stopped, {
      ...stopped,
      version: stopped.version + 1,
      hostState: "connected",
      hostUpdatedAt: T0 + 1,
    }),
    true,
    "a fresh higher version may restart the host",
  );
  const starting = makeTicket({ state: "active", hostState: "starting", hostUpdatedAt: T0 });
  assert.equal(
    acceptTicketTransition(starting, { ...starting, hostState: "none" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(active, {
      ...active,
      state: "assigned",
      hostState: "stopped",
      hostUpdatedAt: T0,
    }),
    true,
  );
  assert.equal(
    acceptTicketTransition(active, { ...active, consentState: "revoked" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(active, {
      ...active,
      permissions: { ...active.permissions, allowFileClipboard: true },
    }),
    false,
  );

  // Expected-id/owner/topic options and new-ticket gating.
  assert.equal(acceptTicketTransition(null, owned, { expectedId: "other" }), false);
  assert.equal(acceptTicketTransition(null, owned, { expectedOwnerId: "agent-b" }), false);
  assert.equal(acceptTicketTransition(null, owned, { expectedTopic: "banana" }), false);
  assert.equal(acceptTicketTransition(null, owned, { expectedId: owned.id }), true);
  assert.equal(acceptTicketTransition(owned, { ...owned, id: "ticket-2" }), false);
  assert.equal(
    acceptTicketTransition(owned, { ...owned, id: "ticket-2" }, { allowNew: true }),
    true,
  );

  // Revocation only proceeds when the fresh server state is the same ticket,
  // owner and still-granted, live, unexpired consent.
  const target = makeTicket({
    state: "active",
    consentState: "granted",
    version: 3,
  });
  assert.equal(shouldSendRevoke(target.id, "agent-a", target, T0), true);
  assert.equal(shouldSendRevoke("ticket-2", "agent-a", target, T0), false);
  assert.equal(shouldSendRevoke(target.id, "agent-b", target, T0), false);
  assert.equal(shouldSendRevoke(target.id, "", target, T0), false);
  assert.equal(shouldSendRevoke(target.id, "agent-a", { ...target, consentState: "revoked" }, T0), false);
  assert.equal(shouldSendRevoke(target.id, "agent-a", { ...target, state: "closed" }, T0), false);
  assert.equal(
    shouldSendRevoke(target.id, "agent-a", target, target.expiresAt),
    false,
  );

  // Owner loss/replacement (including A -> null -> B) and host/topic helpers.
  assert.equal(ownerTransition("agent-a", "agent-a"), "none");
  assert.equal(ownerTransition("agent-a", null), "lost");
  assert.equal(ownerTransition(null, "agent-b"), "assigned");
  assert.equal(ownerTransition("agent-a", "agent-b"), "replaced");
  assert.equal(ownerTransition(undefined, "agent-a"), "none");
  assert.equal(isCustomerTopic("apple"), true);
  assert.equal(isCustomerTopic("mango"), false);
  for (const state of ["starting", "connected", "stopping", "failed"] as const) {
    assert.equal(isHostPendingState(state), true, `${state} is pending`);
  }
  for (const state of ["none", "stopped", undefined] as const) {
    assert.equal(isHostPendingState(state), false, `${String(state)} is not pending`);
  }
  // After a failed host the server requires an explicit stop, so failed is
  // pending until stopped and blocks both new tickets and fresh consent.
  const failed = makeTicket({ state: "active", hostState: "failed", hostUpdatedAt: T0 });
  assert.equal(isHostPendingState(failed.hostState), true);
  assert.equal(canIssueConsent(failed, T0, false), false);
  assert.equal(
    acceptTicketTransition(failed, { ...failed, hostState: "stopped", hostUpdatedAt: T0 + 1 }),
    true,
  );
  assert.equal(
    acceptTicketTransition(failed, { ...failed, hostState: "none" }),
    false,
    "failed cannot settle to none without an explicit stopped receipt",
  );
  assert.equal(
    acceptTicketTransition(failed, { ...failed, hostState: "none", hostUpdatedAt: T0 + 1 }),
    false,
    "failed cannot settle to none even with a newer host timestamp",
  );
  assert.equal(
    acceptTicketTransition(withoutHostAt(failed), {
      ...withoutHostAt(failed),
      hostState: "none",
    }),
    false,
    "failed cannot settle to none when host times are absent",
  );
  const stopping = makeTicket({ state: "active", hostState: "stopping", hostUpdatedAt: T0 });
  assert.equal(
    acceptTicketTransition(stopping, { ...stopping, hostState: "none" }),
    false,
    "stopping cannot settle to none at the same version",
  );
  assert.equal(
    acceptTicketTransition(stopping, {
      ...stopping,
      hostState: "none",
      hostUpdatedAt: T0 + 1,
    }),
    false,
    "stopping cannot settle to none even with a newer host timestamp",
  );
  assert.equal(
    acceptTicketTransition(withoutHostAt(stopping), {
      ...withoutHostAt(stopping),
      hostState: "none",
    }),
    false,
    "stopping cannot settle to none when host times are absent",
  );
  assert.equal(
    acceptTicketTransition(stopping, {
      ...stopping,
      hostState: "stopped",
      hostUpdatedAt: T0 + 1,
    }),
    true,
    "stopping still settles to an explicit stopped receipt",
  );

  // Mutation replies racing a status poll: identical already-applied replies
  // are not conflicts, newer versions are never undone, and stale lower
  // versions never overwrite the newer snapshot.
  assert.equal(sameTicketSnapshot(active, { ...active }), true);
  assert.equal(sameTicketSnapshot(active, { ...active, hostState: "stopped" }), false);
  const issuedReply = makeTicket({
    state: "active",
    version: 4,
    consentState: "granted",
    hostState: "connected",
    hostUpdatedAt: T0,
  });
  assert.equal(
    classifyTicketReply(active, { id: active.id, ownerId: active.ownerId, topic: active.topic }, issuedReply),
    "apply",
  );
  assert.equal(
    classifyTicketReply(issuedReply, { id: active.id, ownerId: active.ownerId, topic: active.topic }, issuedReply),
    "already-applied",
  );
  const newer = { ...issuedReply, version: 5, hostState: "stopped" as const };
  assert.equal(
    classifyTicketReply(newer, { id: active.id, ownerId: active.ownerId, topic: active.topic }, issuedReply),
    "newer",
  );
  assert.equal(
    classifyTicketReply(active, { id: active.id, ownerId: "agent-b", topic: active.topic }, issuedReply),
    "conflict",
  );
  assert.equal(
    classifyTicketReply(issuedReply, { id: active.id, ownerId: active.ownerId, topic: active.topic }, { ...issuedReply, consentState: "none" }),
    "conflict",
  );
  assert.equal(
    acceptTicketTransition(newer, issuedReply),
    false,
    "an older version reply cannot undo a newer applied version",
  );
});

test("strict host stop consent clearing variant is accepted and exact variants rejected", () => {
  const makeTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: "ticket-1",
    topic: "apple",
    state: "assigned",
    version: 4,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-a",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions: {
      allowViewScreen: true,
      allowMouseKeyboard: true,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
    hostState: "none",
    hostUpdatedAt: T0,
    consentState: "none",
    ...overrides,
  });
  const clearedPermissions = {
    allowViewScreen: false,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  };
  const activeGranted = makeTicket({
    state: "active",
    version: 4,
    hostState: "connected",
    hostUpdatedAt: T0,
    consentState: "granted",
  });
  const cleared = {
    ...activeGranted,
    state: "assigned",
    hostState: "stopped",
    hostUpdatedAt: T0 + 1,
    consentState: "expired",
    code: null,
    codeExpiresAt: null,
    permissions: clearedPermissions,
  } as unknown as Ticket;

  // The strict host stop consumes granted consent without bumping the version.
  assert.equal(acceptTicketTransition(activeGranted, cleared), true);
  assert.equal(
    acceptTicketTransition(activeGranted, cleared, {
      expectedId: activeGranted.id,
      expectedOwnerId: activeGranted.ownerId,
      expectedTopic: activeGranted.topic,
    }),
    true,
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, hostUpdatedAt: T0 }),
    true,
    "a non-decreasing host timestamp is monotonic evidence",
  );
  // The legacy unchanged-consent stop transition remains accepted.
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...activeGranted,
      state: "assigned",
      hostState: "stopped",
      hostUpdatedAt: T0,
    }),
    true,
  );

  // Partial clearing, missing/non-boolean permissions and numeric codes fail.
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, code: "48291307" }),
    false,
    "a retained support code is partial clearing",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, code: 48291307 as unknown as string }),
    false,
    "a numeric support code is not a cleared code",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, codeExpiresAt: T0 + 300_000 }),
    false,
    "a retained code expiry is partial clearing",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      permissions: { ...clearedPermissions, allowViewScreen: true },
    }),
    false,
    "a retained permission is partial clearing",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      permissions: { ...clearedPermissions, enablePrivacyScreen: true },
    }),
    false,
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      permissions: {
        allowViewScreen: false,
        allowMouseKeyboard: false,
        allowFileClipboard: false,
      } as unknown as Ticket["permissions"],
    }),
    false,
    "a missing permission key is not cleared permissions",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      permissions: {
        ...clearedPermissions,
        allowViewScreen: "false",
      } as unknown as Ticket["permissions"],
    }),
    false,
    "a non-boolean permission is invalid",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      permissions: null as unknown as Ticket["permissions"],
    }),
    false,
    "missing permissions are invalid",
  );

  // A new grant at the same version is not a consumption.
  assert.equal(
    acceptTicketTransition(
      { ...activeGranted, consentState: "none", code: null, codeExpiresAt: null, permissions: clearedPermissions } as unknown as Ticket,
      { ...cleared, consentState: "granted" },
    ),
    false,
  );
  assert.equal(
    acceptTicketTransition(
      { ...activeGranted, consentState: "revoked" },
      { ...cleared, consentState: "granted" },
    ),
    false,
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, consentState: "granted" }),
    false,
  );

  // Host evidence must be present and monotonic.
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, hostUpdatedAt: T0 - 1 }),
    false,
    "an older host update cannot consume consent",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      hostUpdatedAt: null as unknown as number,
    }),
    false,
    "missing host evidence cannot consume consent",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, {
      ...cleared,
      hostUpdatedAt: Number.NaN,
    }),
    false,
    "non-finite host evidence cannot consume consent",
  );

  // Identity, owner, host state, state direction and terminal monotonicity hold.
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, ownerId: "agent-b" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, id: "ticket-2" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, topic: "banana" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, hostState: "connected" }),
    false,
    "only a stopped host consumes consent",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, hostState: "failed" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(
      { ...activeGranted, state: "assigned" },
      cleared,
    ),
    false,
    "consumption only runs from active to assigned",
  );
  assert.equal(
    acceptTicketTransition(
      { ...activeGranted, consentState: "revoked" },
      cleared,
    ),
    false,
    "only granted consent is consumed",
  );
  assert.equal(
    acceptTicketTransition(activeGranted, { ...cleared, state: "active" }),
    false,
  );
  assert.equal(
    acceptTicketTransition(
      makeTicket({ state: "closed", version: 4, consentState: "granted" }),
      cleared,
    ),
    false,
    "a terminal ticket cannot be resurrected at the same version",
  );
  assert.equal(
    acceptTicketTransition(cleared, {
      ...activeGranted,
      version: cleared.version,
      hostUpdatedAt: T0 + 5,
    } as unknown as Ticket),
    false,
    "consumed consent cannot be resurrected or regranted at the same version",
  );
});

test("unconfirmed host stop evidence survives reset and missing/incomplete status until matching stopped", () => {
  const makeTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: "ticket-1",
    topic: "apple",
    state: "cancelled",
    version: 3,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-a",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions: {
      allowViewScreen: false,
      allowMouseKeyboard: false,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
    hostState: "none",
    hostUpdatedAt: T0,
    consentState: "none",
    ...overrides,
  });
  const key = "tab-key-a";
  const stopping = makeTicket({ hostState: "stopping" });
  const failed = makeTicket({ state: "active", hostState: "failed" });
  const connected = makeTicket({ hostState: "connected" });

  assert.equal(isUnconfirmedStopHostState("stopping"), true);
  assert.equal(isUnconfirmedStopHostState("failed"), true);
  for (const state of ["none", "starting", "connected", "stopped", undefined] as const) {
    assert.equal(isUnconfirmedStopHostState(state), false, `${String(state)} is not an unconfirmed stop`);
  }

  const evidence = nextHostStopEvidence(null, key, stopping);
  assert.deepEqual(evidence, { key, ticketId: "ticket-1" });
  assert.equal(hasUnconfirmedHostStop(evidence, key), true);
  assert.equal(hasUnconfirmedHostStop(evidence, "other-key"), false);
  assert.equal(hasUnconfirmedHostStop(null, key), false);
  assert.deepEqual(nextHostStopEvidence(null, key, failed), { key, ticketId: "ticket-1" });

  // A BFCache reset forgets the in-memory ticket but keeps same-key evidence;
  // missing/404 status must therefore retain the key and block a new request.
  assert.deepEqual(
    hostStopEvidenceOnReset(evidence, key, { id: "ticket-1", key }, stopping),
    evidence,
  );
  assert.equal(hasUnconfirmedHostStop(hostStopEvidenceOnReset(evidence, key, null, null), key), true);
  assert.equal(hasUnconfirmedHostStop(nextHostStopEvidence(evidence, key, null), key), true);

  // Incomplete or "none" host fields are not a confirmed stop.
  assert.deepEqual(nextHostStopEvidence(evidence, key, makeTicket({ hostState: "none" })), evidence);
  const omitted = makeTicket();
  delete (omitted as { hostState?: Ticket["hostState"] }).hostState;
  assert.deepEqual(nextHostStopEvidence(evidence, key, omitted), evidence);
  assert.deepEqual(nextHostStopEvidence(evidence, key, connected), evidence);

  // Only a matching explicit stopped receipt from the same ticket clears it.
  const stopped = makeTicket({ hostState: "stopped", hostUpdatedAt: T0 + 1 });
  assert.equal(nextHostStopEvidence(evidence, key, stopped), null);
  assert.equal(nextHostStopEvidence(evidence, "other-key", stopped), null);
  assert.equal(acceptTicketTransition(stopped, { ...stopped, hostState: "connected" }), false);
  assert.equal(
    acceptTicketTransition(stopped, { ...stopped, hostState: "failed", hostUpdatedAt: T0 + 2 }),
    false,
    "a stopped host stays final at the same version",
  );
  assert.equal(nextHostStopEvidence(null, key, stopped), null);

  // A different ticket id under the same key resets stale evidence.
  assert.equal(nextHostStopEvidence(evidence, key, makeTicket({ id: "ticket-2" })), null);
  const nextStopping = makeTicket({ id: "ticket-2", hostState: "stopping" });
  assert.deepEqual(nextHostStopEvidence(evidence, key, nextStopping), {
    key,
    ticketId: "ticket-2",
  });

  // Switching to an unrelated/new tab key never leaks evidence for the old key.
  assert.equal(hostStopEvidenceOnReset(evidence, "other-key", { id: "ticket-1", key }, stopping), null);
  assert.equal(hostStopEvidenceOnReset(evidence, null, null, null), null);
  assert.deepEqual(
    hostStopEvidenceOnReset(
      evidence,
      "other-key",
      { id: "ticket-2", key: "other-key" },
      nextStopping,
    ),
    { key: "other-key", ticketId: "ticket-2" },
  );

  // Wiring: the client keeps a private key+ticket ref, retains on 404/none,
  // blocks create/delete, resets on scope change, and never logs or renders it.
  const stripComments = (source: string) =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+\/\/.*$/gm, "");
  const view = stripComments(
    readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8"),
  );
  assert.match(view, /const stopEvidenceRef = useRef<HostStopEvidence \| null>\(null\);/);
  assert.match(
    view,
    /syncStopEvidence\(\s*nextHostStopEvidence\(stopEvidenceRef\.current, readSupportKey\(\), next\),\s*\);/,
  );
  assert.match(
    view,
    /hostStopEvidenceOnReset\(\s*stopEvidenceRef\.current,\s*readSupportKey\(\),\s*pinnedTicketRef\.current,\s*latestTicketRef\.current,\s*\)/,
  );
  assert.match(view, /if \(hasUnconfirmedHostStop\(stopEvidenceRef\.current, key\)\) return false;/);
  assert.match(
    view,
    /const stopUnconfirmed = hasUnconfirmedHostStop\(stopEvidenceRef\.current, key\);\s*if \(!stopUnconfirmed && clearKeyIfCurrent\(key, generation\)\)/,
  );
  assert.match(view, /!scopeGate &&\s*!stopEvidencePending &&/);
  assert.match(view, /hasUnconfirmedHostStop\(stopEvidenceRef\.current, readSupportKey\(\)\)/);
  assert.match(view, /syncStopEvidence\(\{ key, ticketId: current\.id \}\);/);
  assert.match(view, /syncStopEvidence\(null\);/);
  assert.doesNotMatch(view, /console\.(?:log|debug|info|warn|error)\(/);
  assert.doesNotMatch(view, /\{stopEvidenceRef\.current/);
});

test("cancel intent creates stop evidence only for a genuine prior host", () => {
  const makeTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: "ticket-1",
    topic: "apple",
    state: "cancelled",
    version: 3,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-a",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions: {
      allowViewScreen: false,
      allowMouseKeyboard: false,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
    hostState: "none",
    hostUpdatedAt: T0,
    consentState: "none",
    ...overrides,
  });
  const key = "tab-key-a";

  for (const state of ["starting", "connected", "stopping", "failed"] as const) {
    assert.equal(requiresHostStopOnCancel(state), true, `${state} requires stop evidence`);
  }
  for (const state of ["none", "stopped", undefined] as const) {
    assert.equal(
      requiresHostStopOnCancel(state),
      false,
      `${String(state)} must not invent pending stop evidence`,
    );
  }

  // A cancel response with no host/stopped host does not pin the key when no
  // evidence existed before; stopping/failed replies still pin the ticket.
  assert.equal(nextHostStopEvidence(null, key, makeTicket({ hostState: "none" })), null);
  assert.equal(nextHostStopEvidence(null, key, makeTicket({ hostState: "stopped" })), null);
  const omitted = makeTicket();
  delete (omitted as { hostState?: Ticket["hostState"] }).hostState;
  assert.equal(nextHostStopEvidence(null, key, omitted), null);
  assert.deepEqual(
    nextHostStopEvidence(null, key, makeTicket({ hostState: "stopping" })),
    { key, ticketId: "ticket-1" },
  );
  assert.deepEqual(
    nextHostStopEvidence(null, key, makeTicket({ hostState: "failed" })),
    { key, ticketId: "ticket-1" },
  );

  // Preexisting known stop evidence survives failed cancellation, scope reset,
  // missing/404 checks and incomplete status until an explicit stopped receipt.
  const evidence = { key, ticketId: "ticket-1" };
  assert.deepEqual(nextHostStopEvidence(evidence, key, makeTicket({ hostState: "none" })), evidence);
  assert.deepEqual(nextHostStopEvidence(evidence, key, omitted), evidence);
  assert.deepEqual(
    hostStopEvidenceOnReset(evidence, key, { id: "ticket-1", key }, makeTicket()),
    evidence,
  );
  assert.equal(nextHostStopEvidence(evidence, key, makeTicket({ hostState: "stopped" })), null);

  // View wiring: cancel intent still records pending stop separately, but only
  // creates evidence for a genuine prior host and leaves unknown evidence alone.
  const stripComments = (source: string) =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+\/\/.*$/gm, "");
  const view = stripComments(
    readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8"),
  );
  assert.match(
    view,
    /cancelInFlightRef\.current = true;\s*if \(requiresHostStopOnCancel\(current\.hostState\)\) \{\s*setStopPending\(true\);\s*syncStopEvidence\(\{ key, ticketId: current\.id \}\);\s*\}/,
  );
  // Pre-host cancellations (none/unset) must not set stop pending; only the
  // genuine host lifecycle does, while prior known evidence is left intact.
  assert.equal(
    (view.match(/setStopPending\(true\)/g) ?? []).length,
    1,
    "only cancel intent may set stop pending",
  );
  assert.doesNotMatch(
    view,
    /cancelInFlightRef\.current = true;\s*setStopPending\(true\);/,
  );
  assert.match(
    view,
    /if \(requiresHostStopOnCancel\(current\.hostState\)\) \{\s*setStopPending\(true\);\s*syncStopEvidence\(\{ key, ticketId: current\.id \}\);\s*\}\s*setCancelBusy\(true\);/,
  );
});

test("host stop evidence hydrates the same-key marker and releases only for matching stopped or key changes", () => {
  const key = "tab-key-a";
  const otherKey = "tab-key-b";
  const makeTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: "ticket-1",
    topic: "apple",
    state: "active",
    version: 4,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-a",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions: {
      allowViewScreen: true,
      allowMouseKeyboard: false,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
    hostState: "connected",
    hostUpdatedAt: T0,
    consentState: "granted",
    ...overrides,
  });
  const evidence = { key, ticketId: "ticket-1" };

  // Cold reload/portal hydration accepts only a same-key marker.
  assert.deepEqual(hydrateHostStopEvidence(null, key, "ticket-1"), evidence);
  assert.equal(hydrateHostStopEvidence(null, key, null), null);
  assert.equal(hydrateHostStopEvidence(null, key, ""), null);
  assert.equal(hydrateHostStopEvidence(null, null, "ticket-1"), null);
  assert.equal(hydrateHostStopEvidence(evidence, key, "ticket-stale"), evidence);
  assert.equal(
    hydrateHostStopEvidence({ key: otherKey, ticketId: "ticket-9" }, key, null),
    null,
  );
  assert.deepEqual(
    hydrateHostStopEvidence({ key: otherKey, ticketId: "ticket-9" }, key, "ticket-1"),
    evidence,
  );

  // Only an explicit stopped receipt for the exact key and ticket matches.
  assert.equal(isMatchingHostStopReceipt(evidence, key, makeTicket({ hostState: "stopped" })), true);
  assert.equal(
    isMatchingHostStopReceipt(evidence, key, makeTicket({ id: "ticket-2", hostState: "stopped" })),
    false,
  );
  assert.equal(isMatchingHostStopReceipt(evidence, otherKey, makeTicket({ hostState: "stopped" })), false);
  assert.equal(isMatchingHostStopReceipt(evidence, key, makeTicket({ hostState: "none" })), false);
  assert.equal(isMatchingHostStopReceipt(evidence, key, null), false);

  // Real evidence is persisted for the current key only, never for another key.
  assert.deepEqual(hostStopStorageChange(null, evidence, key, null), {
    remember: evidence,
    forget: null,
  });
  assert.deepEqual(hostStopStorageChange(null, evidence, otherKey, null), {
    remember: null,
    forget: null,
  });

  // Unsafe resets, 404/incomplete snapshots and missing tickets never release.
  assert.deepEqual(hostStopStorageChange(evidence, null, key, makeTicket({ hostState: "none" })), {
    remember: null,
    forget: null,
  });
  assert.deepEqual(hostStopStorageChange(evidence, null, key, makeTicket({ hostState: "connected" })), {
    remember: null,
    forget: null,
  });
  assert.deepEqual(hostStopStorageChange(evidence, null, key, null), {
    remember: null,
    forget: null,
  });

  // A matching stopped receipt releases the exact binding.
  assert.deepEqual(hostStopStorageChange(evidence, null, key, makeTicket({ hostState: "stopped" })), {
    remember: null,
    forget: evidence,
  });
  // Genuine key removal or change releases the old binding.
  assert.deepEqual(hostStopStorageChange(evidence, null, null, makeTicket()), {
    remember: null,
    forget: evidence,
  });
  assert.deepEqual(hostStopStorageChange(evidence, null, otherKey, makeTicket()), {
    remember: null,
    forget: evidence,
  });
  // A replaced ticket binding under the same key releases the old ticket.
  const nextEvidence = { key, ticketId: "ticket-2" };
  assert.deepEqual(
    hostStopStorageChange(evidence, nextEvidence, key, makeTicket({ id: "ticket-2", hostState: "stopping" })),
    { remember: nextEvidence, forget: evidence },
  );
  const otherEvidence = { key: otherKey, ticketId: "ticket-9" };
  assert.deepEqual(
    hostStopStorageChange(evidence, otherEvidence, otherKey, makeTicket({ id: "ticket-9", hostState: "failed" })),
    { remember: otherEvidence, forget: evidence },
  );
});

test("terminal host stop evidence persists before reload while nonterminal active hosts stay usable", () => {
  const key = "tab-key-a";
  const makeTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    id: "ticket-1",
    topic: "apple",
    state: "active",
    version: 4,
    createdAt: T0,
    expiresAt: T0 + 60_000,
    ownerId: "agent-a",
    code: "48291307",
    codeExpiresAt: T0 + 300_000,
    permissions: {
      allowViewScreen: true,
      allowMouseKeyboard: false,
      allowFileClipboard: false,
      enablePrivacyScreen: false,
    },
    hostState: "connected",
    hostUpdatedAt: T0,
    consentState: "none",
    ...overrides,
  });
  const withoutHostState = (ticket: Ticket): Ticket => {
    const copy = { ...ticket };
    delete (copy as { hostState?: Ticket["hostState"] }).hostState;
    return copy;
  };

  // A terminal ticket with any live host lifecycle still owes a stop receipt.
  for (const state of ["cancelled", "closed", "expired"] as const) {
    for (const hostState of ["starting", "connected", "stopping", "failed"] as const) {
      const ticket = makeTicket({ state, hostState });
      const evidence = { key, ticketId: ticket.id };
      assert.equal(isTicketHostStopPending(ticket), true, `${state} ${hostState} owes a stop`);
      assert.deepEqual(nextHostStopEvidence(null, key, ticket), evidence);
      assert.deepEqual(hostStopStorageChange(null, evidence, key, ticket), {
        remember: evidence,
        forget: null,
      });
      assert.deepEqual(
        hostStopEvidenceOnReset(null, key, { id: ticket.id, key }, ticket),
        evidence,
        `${state} ${hostState} survives a reload reset`,
      );
    }
    for (const hostState of ["none", "stopped"] as const) {
      const ticket = makeTicket({ state, hostState });
      assert.equal(isTicketHostStopPending(ticket), false, `${state} ${hostState} is settled`);
      assert.equal(nextHostStopEvidence(null, key, ticket), null);
      assert.equal(hostStopEvidenceOnReset(null, key, { id: ticket.id, key }, ticket), null);
    }
    const omitted = withoutHostState(makeTicket({ state }));
    assert.equal(isTicketHostStopPending(omitted), false);
    assert.equal(nextHostStopEvidence(null, key, omitted), null);
    assert.equal(hostStopEvidenceOnReset(null, key, { id: omitted.id, key }, omitted), null);
  }

  // A regular live ticket with a starting/connected host and no stop intent
  // remains usable: no stop evidence is invented or hydrated.
  for (const state of ["waiting", "assigned", "active"] as const) {
    for (const hostState of ["starting", "connected", "none", "stopped"] as const) {
      const ticket = makeTicket({ state, hostState });
      assert.equal(isTicketHostStopPending(ticket), false, `${state} ${hostState} stays usable`);
      assert.equal(nextHostStopEvidence(null, key, ticket), null);
      assert.equal(hostStopEvidenceOnReset(null, key, { id: ticket.id, key }, ticket), null);
      assert.deepEqual(hostStopStorageChange(null, null, key, ticket), {
        remember: null,
        forget: null,
      });
    }
    const omitted = withoutHostState(makeTicket({ state }));
    assert.equal(isTicketHostStopPending(omitted), false);
    assert.equal(nextHostStopEvidence(null, key, omitted), null);
    for (const hostState of ["stopping", "failed"] as const) {
      const ticket = makeTicket({ state, hostState });
      const evidence = { key, ticketId: ticket.id };
      assert.equal(isTicketHostStopPending(ticket), true, `${state} ${hostState} owes a stop`);
      assert.deepEqual(nextHostStopEvidence(null, key, ticket), evidence);
      assert.deepEqual(hostStopStorageChange(null, evidence, key, ticket), {
        remember: evidence,
        forget: null,
      });
      assert.deepEqual(
        hostStopEvidenceOnReset(null, key, { id: ticket.id, key }, ticket),
        evidence,
      );
    }
  }

  // Existing stop intent evidence for a nonterminal active host is preserved
  // until the host confirms stopped.
  const activeConnected = makeTicket({ state: "active", hostState: "connected" });
  const evidence = { key, ticketId: activeConnected.id };
  assert.deepEqual(nextHostStopEvidence(evidence, key, activeConnected), evidence);
  assert.deepEqual(
    hostStopEvidenceOnReset(evidence, key, { id: activeConnected.id, key }, activeConnected),
    evidence,
  );
  assert.deepEqual(hostStopStorageChange(evidence, evidence, key, activeConnected), {
    remember: evidence,
    forget: null,
  });
  assert.equal(nextHostStopEvidence(evidence, key, makeTicket({ hostState: "stopped" })), null);
});

test("customer client hydrates same-key stop evidence and pins revoke host stops", () => {
  const stripComments = (source: string) =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+\/\/.*$/gm, "");
  const view = stripComments(
    readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8"),
  );

  // The tab-scoped marker uses only the shared helpers; the UI never touches
  // storage directly and never renders the opaque request id.
  const supportImport = view.match(/import \{[\s\S]*?\} from "\.\.\/lib\/supportTicket\.ts";/);
  assert.ok(supportImport, "support ticket helper import must exist");
  for (const helper of ["readHostStopId", "rememberHostStop", "forgetHostStop"]) {
    assert.match(supportImport[0], new RegExp(`\\b${helper}\\b`));
  }
  assert.doesNotMatch(view, /sessionStorage|localStorage|indexedDB|document\.cookie/);

  // Persistence/release is decided by the lifecycle policy for the current key.
  assert.match(
    view,
    /const change = hostStopStorageChange\(\s*previous,\s*next,\s*readSupportKey\(\),\s*latestTicketRef\.current,\s*\);/,
  );
  assert.match(view, /forgetHostStop\(change\.forget\.key, change\.forget\.ticketId\);/);
  assert.match(view, /rememberHostStop\(change\.remember\.key, change\.remember\.ticketId\);/);

  // Cold reload and portal transitions hydrate only the same-key marker.
  assert.match(view, /const storedTicketId = readHostStopId\(key\);/);
  assert.match(
    view,
    /hydrateHostStopEvidence\(\s*stopEvidenceRef\.current,\s*key,\s*storedTicketId,\s*\)/,
  );
  assert.match(view, /hydrateStopEvidence\(readSupportKey\(\)\)/);
  assert.match(view, /\[hydrateStopEvidence, portalHandoff, supportEnabled, restoreEpoch\]/);
  assert.match(
    view,
    /const key = readSupportKey\(\);\s*if \(!key\) \{[\s\S]{0,500}?return;\s*\}\s*hydrateStopEvidence\(key\);/,
  );

  // Before sending revoke, a real host lifecycle pins same-key stop evidence.
  const revoke = view.match(/const handleRevokeConsent = async \(\) => \{[\s\S]*?\n  \};/);
  assert.ok(revoke, "revoke handler must exist");
  assert.match(
    revoke[0],
    /if \(requiresHostStopOnCancel\(fresh\.hostState\)\) \{\s*syncStopEvidence\(\{ key, ticketId: fresh\.id \}\);\s*\}\s*revokeSent = true;\s*const revoked = await sendSupportTicket/,
  );
  const pinIndex = revoke[0].indexOf("if (requiresHostStopOnCancel(fresh.hostState)) {");
  const sendIndex = revoke[0].indexOf('action: "revoke"');
  assert.ok(pinIndex > 0 && sendIndex > pinIndex, "revoke must pin evidence before sending");
  // A terminal revoke reply that still lacks a stopped receipt keeps recovery.
  assert.match(
    revoke[0],
    /if \(canClearKeyForTicket\(applied\)\) \{\s*if \(\s*!clearKeyIfCurrent\(key, generation\) &&\s*hasUnconfirmedHostStop\(stopEvidenceRef\.current, key\) &&\s*readSupportKey\(\) === key\s*\) \{\s*setTicketRecoveryRequired\(true\);\s*\}\s*\}/,
  );

  // Polling continues while same-key stop evidence awaits the stopped receipt.
  assert.match(
    view,
    /const pollTicketId =\s*supportEnabled &&\s*supportTicket != null &&\s*\(!ticketTerminal \|\| hostPending \|\| stopEvidencePending\)/,
  );
});

test("customer client fails closed without capabilities and shows only server ticket permissions", async () => {
  const stripComments = (source: string) =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+\/\/.*$/gm, "");

  const view = stripComments(
    readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8"),
  );
  const consent = stripComments(
    readFileSync(new URL("../src/customer/customerConsent.ts", import.meta.url), "utf8"),
  );
  const support = readFileSync(new URL("../src/lib/supportTicket.ts", import.meta.url), "utf8");

  // Capabilities gate is fail-closed: only an explicit enabled:true unlocks the service.
  const originalFetch = globalThis.fetch;
  const jsonResponse = (payload: unknown, ok = true, status = 200) =>
    ({ ok, status, json: async () => payload }) as unknown as Response;
  const permissionPayload = {
    allowViewScreen: true,
    allowMouseKeyboard: true,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  };
  try {
    globalThis.fetch = (async () => jsonResponse({})) as unknown as typeof fetch;
    assert.equal(await supportAvailable(), false, "missing capabilities keep the client unavailable");
    globalThis.fetch = (async () => jsonResponse({ enabled: false })) as unknown as typeof fetch;
    assert.equal(await supportAvailable(), false, "disabled capabilities keep the client unavailable");
    globalThis.fetch = (async () => jsonResponse({ enabled: "true" })) as unknown as typeof fetch;
    assert.equal(await supportAvailable(), false, "only literal enabled:true enables support");
    globalThis.fetch = (async () => jsonResponse({ enabled: true }, false, 503)) as unknown as typeof fetch;
    assert.equal(await supportAvailable(), false, "a failed capabilities probe fails closed");
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    assert.equal(await supportAvailable(), false, "a rejected probe fails closed");
    globalThis.fetch = (async () => jsonResponse({ enabled: true })) as unknown as typeof fetch;
    assert.equal(await supportAvailable(), true, "enabled:true unlocks the service");

    // Ticket permissions and host/consent state come from the validated server
    // payload; the legacy code fields remain only as private DTO compatibility.
    const serverTicket = {
      id: "ticket-1",
      topic: "apple",
      state: "waiting",
      version: 1,
      createdAt: T0,
      expiresAt: T0 + 60_000,
      ownerId: "agent-1",
      code: "48291307",
      codeExpiresAt: T0 + 300_000,
      permissions: permissionPayload,
    };
    const captured: { body: Record<string, unknown> | null } = { body: null };
    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      captured.body = JSON.parse(String(init?.body ?? "null")) as Record<string, unknown>;
      return jsonResponse({ ticket: serverTicket });
    }) as unknown as typeof fetch;
    const issued = await sendSupportTicket({
      action: "issue",
      key: "tab-key",
      permissions: permissionPayload,
      version: 1,
      ownerId: "agent-1",
    });
    assert.equal(issued.code, "48291307", "the server code DTO is preserved privately for compatibility");
    assert.equal(issued.ownerId, "agent-1");
    assert.deepEqual(issued.permissions, permissionPayload, "ticket permissions are the server's");
    assert.equal(captured.body?.action, "issue");
    assert.equal(captured.body?.key, "tab-key");
    assert.equal(captured.body?.version, 1, "explicit consent targets the current server version");
    assert.equal(captured.body?.ownerId, "agent-1", "explicit consent is scoped to the owning agent");

    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      captured.body = JSON.parse(String(init?.body ?? "null")) as Record<string, unknown>;
      return jsonResponse({ ticket: { ...serverTicket, version: 2, consentState: "revoked" } });
    }) as unknown as typeof fetch;
    const revoked = await sendSupportTicket({
      action: "revoke",
      key: "tab-key",
      version: 1,
      ownerId: "agent-1",
    });
    assert.equal(revoked.consentState, "revoked");
    assert.equal(captured.body?.action, "revoke", "revocation is its own request");
    assert.equal(captured.body?.version, 1);
    assert.equal(captured.body?.ownerId, "agent-1");
    assert.equal("permissions" in (captured.body ?? {}), false, "revocation carries no permission grant");

    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      captured.body = JSON.parse(String(init?.body ?? "null")) as Record<string, unknown>;
      return jsonResponse({ ticket: { ...serverTicket, code: null, codeExpiresAt: null } });
    }) as unknown as typeof fetch;
    const unissued = await sendSupportTicket({ action: "create", key: "tab-key" });
    assert.equal(unissued.code, null, "no local code is fabricated before the server issues one");
    assert.equal(captured.body?.action, "create");
    assert.equal("permissions" in (captured.body ?? {}), false, "creating a ticket grants no permissions");

    globalThis.fetch = (async () =>
      jsonResponse({ ticket: { ...serverTicket, code: undefined } })) as unknown as typeof fetch;
    await assert.rejects(
      () => sendSupportTicket({ action: "status", key: "tab-key" }),
      "a malformed server ticket DTO, including the legacy private code field, is rejected",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Unavailable by default: when the capabilities probe has not enabled support,
  // ticket actions stay fail-closed and no code or permission is presented as issued.
  assert.match(view, /const \[supportEnabled, setSupportEnabled\] = useState\(false\);/);
  assert.match(
    view,
    /supportAvailable\(\)\s*\.then\(\(enabled\) => \{\s*if \(alive\) setSupportEnabled\(Boolean\(enabled\)\);/,
  );
  assert.match(view, /\.catch\(\(\) => \{\s*if \(alive\) setSupportEnabled\(false\);/);
  assert.match(view, /data-connection=\{supportEnabled \? "connected" : "disconnected"\}/);
  assert.match(view, /data-support-enabled=\{supportEnabled \? "true" : "false"\}/);
  assert.match(view, /data-available=\{supportEnabled \? "true" : "false"\}/);
  assert.match(view, /const canCreateTicket =\s*supportEnabled &&\s*!ticketBlocksNew &&/);
  assert.match(view, /\(!ticketRecoveryRequired \|\| pendingCreateRetry\)/);
  assert.match(
    view,
    /const grantedTicketLabels =[\s\S]{0,80}?supportTicket && consentActive[\s\S]{0,220}?PERMISSION_KEYS\.filter\(\(key\) => supportTicket\.permissions\[key\]\)\.map\([\s\S]{0,100}?copy\.permissions\[key\]\.shortLabel/,
  );
  assert.match(
    view,
    /data-testid="customer-permissions"[\s\S]{0,180}?data-granted=\{\s*supportEnabled &&\s*(?:consentActive|grantedTicketLabels\.length > 0)[\s\S]{0,80}?\? "true" : "false"\s*\}/,
  );

  // The host connection state is server-verified and never inferred locally; a
  // pending shutdown keeps blocking new tickets until the host confirms its stop.
  assert.match(view, /const baseHostState: HostState = supportTicket\?\.hostState \?\? "none";/);
  assert.match(view, /const hostState: HostState =\s*supportTicket == null\s*\?\s*"none"/);
  assert.match(
    view,
    /const hostPending =\s*supportTicket != null && \(hostStopPending \|\| isHostPendingState\(supportTicket\.hostState\)\);/,
  );
  assert.match(view, /const ticketBlocksNew = supportTicket != null && \(!ticketTerminal \|\| hostPending\);/);
  assert.match(view, /if \(isHostPendingState\(ticket\.hostState\)\) return false;/);
  assert.match(view, /hostStopPendingRef\.current && ticket\.hostState !== "stopped"/);

  // The customer enters no support code and never sees an agent number or a
  // ticket UUID; server code fields remain private DTO compatibility only.
  assert.doesNotMatch(view, /customer-client-code|customer-client-copy-code|customer-client-refresh-code|customer-code-expiry/);
  assert.doesNotMatch(view, /ticketCode|codeExpired|canIssueCode/);
  assert.doesNotMatch(view, /customer-agent-code-input/);
  assert.doesNotMatch(view, /supportTicket\.(?:code|codeExpiresAt)\b/);
  assert.doesNotMatch(view, /\{[^}\n]*supportTicket\.id[^}\n]*\}/);
  assert.doesNotMatch(view, /data-testid="[^"]*(?:ticket-id|ticket-uuid|agent-code|support-code)[^"]*"/i);
  // Inspect only string copy, JSX text and attributes (not camelCase DTO
  // identifiers such as agentCode or previousTicketIdRef).
  const visibleCopy = (source: string): string => {
    const chunks: string[] = [];
    let index = 0;
    while (index < source.length) {
      const char = source[index];
      if (char === '"' || char === "'" || char === "`") {
        const quote = char;
        let cursor = index + 1;
        let text = "";
        while (cursor < source.length) {
          const next = source[cursor];
          if (next === "\\") {
            text += source[cursor + 1] ?? "";
            cursor += 2;
            continue;
          }
          if (next === quote) {
            cursor += 1;
            break;
          }
          if (quote === "`" && next === "$" && source[cursor + 1] === "{") {
            cursor += 2;
            let depth = 1;
            while (cursor < source.length && depth > 0) {
              const inner = source[cursor];
              if (inner === "{") depth += 1;
              else if (inner === "}") depth -= 1;
              cursor += 1;
            }
            text += " ";
            continue;
          }
          text += next;
          cursor += 1;
        }
        chunks.push(text);
        index = cursor;
        continue;
      }
      if (char === ">") {
        let cursor = index + 1;
        let text = "";
        while (cursor < source.length) {
          const next = source[cursor];
          if (next === "<" || next === "{" || next === "}" || next === ">" || next === "\n") {
            if (next === "<" && text.trim().length > 0) chunks.push(text);
            break;
          }
          text += next;
          cursor += 1;
        }
      }
      index += 1;
    }
    return chunks.join("\n");
  };
  const visibleText = visibleCopy(view);
  assert.match(visibleText, /Support request/, "copy extraction must see rendered labels");
  for (const label of [
    /지원\s*번호/,
    /지원\s*코드/,
    /상담원\s*번호/,
    /상담원\s*코드/,
    /Support\s*code/i,
    /Agent\s*(?:code|number)/i,
    /Ticket\s*(?:ID|number)/i,
  ]) {
    assert.doesNotMatch(visibleText, label);
  }

  // Creating the request and granting consent are separate explicit user actions:
  // no permission is attached on create and only one issue request exists.
  assert.match(view, /const handleIssueConsent = async \(\) => \{[\s\S]{0,4000}?action:\s*"issue"/);
  assert.match(view, /data-testid="customer-consent-issue"[\s\S]{0,300}?onClick=\{\(\) => void handleIssueConsent\(\)\}/);
  assert.match(view, /disabled=\{formLocked \|\| !issueAllowed\}/);
  assert.match(
    view,
    /canIssueConsent\(current, now, hostStopPendingRef\.current \|\| current\.hostState === "stopping"\)/,
  );
  assert.match(view, /isAcceptedGrant\(current, issued, Date\.now\(\)\)/);
  assert.match(view, /applyTicket\(created\)/);
  assert.match(
    view,
    /applyTicket\(issued, \{\s*expectedId: current\.id,\s*expectedOwnerId: current\.ownerId,\s*expectedTopic: current\.topic,\s*\}\)/,
  );
  assert.equal((view.match(/\baction:\s*"issue"/g) ?? []).length, 1, "consent is issued only in one explicit request");
  const issueCall = view.match(
    /sendSupportTicket\(\s*\{[\s\S]{0,200}?action:\s*"issue",[\s\S]{0,500}?\}\s*,\s*\{[\s\S]{0,200}?\}\s*,?\s*\);/,
  );
  assert.ok(issueCall, "explicit consent must be sent through the support ticket API");
  assert.match(issueCall[0], /key,/);
  assert.match(issueCall[0], /topic:\s*current\.topic/);
  assert.match(issueCall[0], /permissions:\s*toSupportPermissions\((?:consent\.)?permissions\)/);
  assert.match(issueCall[0], /version:\s*(?:current|supportTicket)\.version/);
  assert.match(issueCall[0], /ownerId:\s*(?:current|supportTicket)\.ownerId/);

  const createCall = view.match(
    /sendSupportTicket\(\s*pending\.payload,\s*\{[\s\S]{0,200}?\}\s*,?\s*\);/,
  );
  assert.ok(createCall, "the support request must be created through the support ticket API");
  assert.doesNotMatch(createCall[0], /\bpermissions\s*:/, "creating a ticket must not grant or attach permissions");
  assert.doesNotMatch(createCall[0], /action:\s*"issue"/, "creation must not automatically issue consent");
  const createPayload = view.match(/action:\s*"create",[\s\S]{0,400}?\},/);
  assert.ok(createPayload, "the create payload must be defined for the support ticket API");
  assert.match(createPayload[0], /agentCode:\s*""/, "the internal blank agentCode DTO stays private to the request");
  assert.doesNotMatch(createPayload[0], /\bpermissions\s*:/, "creating a ticket must not grant or attach permissions");
  assert.doesNotMatch(createPayload[0], /action:\s*"issue"/, "creation must not automatically issue consent");

  // Revocation is an independent, versioned request rather than an empty grant.
  assert.match(view, /const handleRevokeConsent = async \(\) => \{[\s\S]{0,5000}?action:\s*"revoke"/);
  assert.match(view, /shouldSendRevoke\(targetTicketId, targetOwnerId, fresh, Date\.now\(\)\)/);
  assert.match(view, /enqueueConsentTask/);
  assert.match(view, /data-testid="customer-consent-revoke"[\s\S]{0,300}?onClick=\{\(\) => void handleRevokeConsent\(\)\}/);
  assert.equal((view.match(/\baction:\s*"revoke"/g) ?? []).length, 1, "consent is revoked in its own request");
  const revokeCall = view.match(
    /sendSupportTicket\(\s*\{[\s\S]{0,200}?action:\s*"revoke",[\s\S]{0,400}?\}\s*,\s*\{[\s\S]{0,200}?\}\s*,?\s*\);/,
  );
  assert.ok(revokeCall, "revocation must be sent through the support ticket API");
  assert.match(revokeCall[0], /key,/);
  assert.match(revokeCall[0], /version:\s*(?:current|supportTicket|fresh)\.version/);
  assert.match(revokeCall[0], /ownerId:\s*(?:current|supportTicket|fresh)\.ownerId/);
  assert.doesNotMatch(revokeCall[0], /\bpermissions\s*:/);

  // Late responses cannot cross ticket/scopes. Transition, immutability,
  // terminal and binding guards are proven behaviorally in ticketLifecycle.
  assert.match(
    view,
    /const isCurrentScope = useCallback\([\s\S]{0,300}?mountedRef\.current &&[\s\S]{0,120}?!signal\?\.aborted &&[\s\S]{0,120}?ticketGenerationRef\.current === generation &&[\s\S]{0,120}?readSupportKey\(\) === key/,
  );

  // Failed mutations are never blindly replayed: the client checks the existing
  // key and keeps controls in recovery until the status has been verified.
  assert.match(
    view,
    /const recoverFromMutationFailure = async \(error: unknown\) => \{[\s\S]{0,700}?setTicketRecoveryRequired\(true\)[\s\S]{0,500}?refreshExistingStatus\(\)/,
  );

  // Connected permission display is exact: only permissions on the server ticket are
  // listed, with their fixed labels, and never the local draft selection.
  assert.match(view, /supportEnabled && grantedTicketLabels\.length > 0 && \(/);
  assert.match(view, /\$\{copy\.grantedForTicketPrefix\}: \$\{grantedTicketLabels\.join\(" · "\)\}/);
  assert.match(
    view,
    /const permissionBadgeLabel = supportEnabled\s*\?\s*consentActive\s*\?\s*copy\.permissionsBadgeGranted\s*:\s*supportTicket &&/,
  );
  assert.doesNotMatch(view, /cc-request-desc|cc-permissions-desc|cc-privacy-note|cc-perm-desc|cc-perm-summary|cc-perm-note/);
  assert.match(view, /const checked = permissions\[key\];/);

  // Lifecycle wiring: cancel, expiry, topic change and leave.
  for (const call of [
    "handleCancelRequest",
    "cancelCustomerRequest",
    "expireCustomerConsent",
    "changeCustomerTopic",
    "invalidateCustomerConsent",
    "beginCustomerRequest",
    "toggleCustomerPermission",
  ]) {
    assert.ok(view.includes(call), `CustomerView must reference ${call}`);
  }
  assert.match(view, /data-testid="customer-request-cancel"/);
  assert.match(view, /window\.addEventListener\("pagehide", clearOnLeave\)/);
  assert.match(view, /window\.addEventListener\("pageshow", clearOnLeave\)/);
  assert.match(view, /window\.addEventListener\("popstate", clearOnLeave\)/);
  assert.match(view, /document\.addEventListener\("visibilitychange", handleVisibility\)/);
  assert.match(view, /onSupport\(displayedFruit, lang\)/);

  // No ad hoc fetches or endpoints in the view/consent modules, and no local code generation.
  assert.match(view, /available as supportAvailable/);
  assert.match(view, /ticket as sendSupportTicket/);
  assert.match(support, /const TICKET_ENDPOINT = "\/api\/support\/ticket";/);
  assert.match(support, /const CAPABILITIES_ENDPOINT = "\/api\/support\/capabilities";/);
  for (const source of [view, consent]) {
    assert.doesNotMatch(source, /\/api\//);
    assert.doesNotMatch(source, /\bfetch\s*\(/);
    assert.doesNotMatch(source, /XMLHttpRequest/);
    assert.doesNotMatch(source, /randomUUID|Math\.random/);
  }
});

test("customer client guards cancel intent, restore errors and poll races", () => {
  const stripComments = (source: string) =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+\/\/.*$/gm, "");
  const view = stripComments(
    readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8"),
  );

  // Cancel intent invalidates in-flight issue/revoke replies immediately, even
  // before the cancel request itself succeeds.
  assert.match(
    view,
    /const handleCancelTicket = async \(\) => \{[\s\S]{0,1500}?cancelIntentRef\.current \+= 1;[\s\S]{0,300}?consentController\.abort\(\);/,
  );
  assert.ok(
    (view.match(/cancelIntentRef\.current !== cancelIntent/g) ?? []).length >= 8,
    "issue and revoke must drop replies after a cancel intent (send, response and error paths)",
  );
  assert.match(
    view,
    /const handleIssueConsent = async \(\) => \{[\s\S]{0,4000}?cancelIntentRef\.current !== cancelIntent[\s\S]{0,4000}?action:\s*"issue"/,
  );
  assert.match(
    view,
    /const handleRevokeConsent = async \(\) => \{[\s\S]{0,4000}?cancelIntentRef\.current !== cancelIntent[\s\S]{0,6000}?action:\s*"revoke"/,
  );
  // Mutation errors re-read the authoritative snapshot rather than replaying.
  assert.match(
    view,
    /const handleCancelTicket = async \(\) => \{[\s\S]{0,4000}?catch \(error: unknown\) \{[\s\S]{0,1200}?recoverFromMutationFailure\(error\)/,
  );

  // A racing status poll that already applied the identical successful reply
  // does not falsely lock the form; newer versions are never undone.
  assert.match(
    view,
    /const outcome = classifyTicketReply\([\s\S]{0,500}?\);/,
  );
  assert.match(view, /!sameTicketSnapshot\(latest, issued\)/);
  assert.match(view, /!sameTicketSnapshot\(latestNow, revoked\)/);

  // Reload with a persisted key: a temporary status error shows retry/restore
  // and blocks a duplicate create, while only definitive missing or terminal
  // settled state discards the key.
  assert.match(view, /const \[restoreBusy, setRestoreBusy\] = useState\(false\);/);
  assert.match(view, /!ticketBlocksNew &&\s*!restoreBusy &&/);
  assert.match(
    view,
    /setRestoreBusy\(true\);[\s\S]{0,5000}?status === 404 \|\| status === 400[\s\S]{0,1200}?latestTicketRef\.current == null && pendingCreateRef\.current == null[\s\S]{0,600}?clearKeyIfCurrent\(key, generation\)[\s\S]{0,2500}?setTicketError\(supportErrorMessage\(error\)\);\s*setTicketRecoveryRequired\(true\);/,
  );

  // Periodic poll failures stay visible and recoverable.
  assert.match(
    view,
    /const poll = async \(\) => \{[\s\S]{0,5000}?catch \(error: unknown\) \{[\s\S]{0,1200}?setTicketError\([\s\S]{0,400}?supportErrorMessage\(error\)[\s\S]{0,300}?setTicketRecoveryRequired\(true\)/,
  );
  assert.match(
    view,
    /const poll = async \(\) => \{[\s\S]{0,5000}?const accepted = applyTicket\(next, \{ expectedId: pollTicketId \}\);[\s\S]{0,400}?setTicketRecoveryRequired\(false\)/,
  );
});

test("customer client pins the visible ticket key and resyncs after a persisted pageshow", () => {
  const stripComments = (source: string) =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+\/\/.*$/gm, "");
  const view = stripComments(
    readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8"),
  );

  // The accepted visible ticket pins its object id and exact tab key privately.
  assert.match(
    view,
    /const pinnedTicketRef = useRef<\{ id: string; key: string \} \| null>\(null\);/,
  );
  assert.match(
    view,
    /const pinAcceptedTicket = useCallback\(\(ticket: SupportTicket, key: string\) => \{\s*pinnedTicketRef\.current = \{ id: ticket\.id, key \};\s*\}, \[\]\);/,
  );
  assert.match(
    view,
    /const pinnedKeyFor = useCallback\(\(ticketId: string\): string \| null => \{[\s\S]{0,400}?pinned\.id !== latest\.id \|\| pinned\.id !== ticketId \|\| pinned\.key !== key/,
  );

  // Every write checks the pinned ticket/key before sending, not only after.
  assert.match(
    view,
    /const handleIssueConsent = async \(\) => \{[\s\S]{0,1500}?const key = pinnedKeyFor\(current\.id\);/,
  );
  assert.match(
    view,
    /const handleRevokeConsent = async \(\) => \{[\s\S]{0,1500}?const key = pinnedKeyFor\(current\.id\);/,
  );
  assert.match(
    view,
    /const handleCancelTicket = async \(\) => \{[\s\S]{0,900}?const key = pinnedKeyFor\(current\.id\);/,
  );
  assert.match(view, /if \(pinnedKeyFor\(current\.id\) !== key\)/);
  assert.match(view, /if \(pinnedKeyFor\(fresh\.id\) !== key\)/);
  assert.match(
    view,
    /const clearKeyIfCurrent = useCallback\([\s\S]{0,600}?pinned\.id !== latest\.id \|\| pinned\.key !== key/,
  );

  // Persisted pageshow invalidates the generation, clears stale ticket/draft
  // and gates mutations until a fresh status matches the authoritative key.
  assert.match(
    view,
    /event\?\.type === "pageshow" && \(event as PageTransitionEvent\)\.persisted/,
  );
  assert.match(
    view,
    /const beginScopeResync = useCallback\(\(\) => \{\s*ticketGenerationRef\.current \+= 1;[\s\S]{0,1800}?setSupportTicket\(null\)[\s\S]{0,1500}?setScopeSyncPending\(true\);\s*setRestoreEpoch\(\(epoch\) => epoch \+ 1\);/,
  );
  assert.match(view, /const scopeGate = supportEnabled && scopeSyncPending;/);
  assert.match(view, /const formLocked = mutationBusy \|\| ticketRecoveryRequired \|\| scopeGate;/);
  assert.match(view, /!ticketBlocksNew &&\s*!restoreBusy &&\s*!scopeGate &&/);

  // Unsupported capabilities release the gate without a status request; a
  // failed network lookup keeps the gate and recovery controls available.
  assert.match(
    view,
    /if \(!supportEnabled\) \{\s*setRestoreBusy\(false\);\s*setTicketRecoveryRequired\(false\);\s*releaseScopeSync\(\);\s*return;\s*\}/,
  );
  assert.match(
    view,
    /setTicketRecoveryRequired\(false\);\s*releaseScopeSync\(\);\s*if \(canClearKeyForTicket\(current\)\) clearKeyIfCurrent\(key, generation\);/,
  );
  assert.match(
    view,
    /setTicketError\(supportErrorMessage\(error\)\);\s*setTicketRecoveryRequired\(true\);\s*\}/,
  );

  // Keys stay private: no logging and no ticket/key rendering.
  assert.doesNotMatch(view, /console\.(?:log|debug|info|warn|error)\(/);
});

test("customer client stays an application shell instead of repeating support portal information", () => {
  const view = readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/customer/customer.css", import.meta.url), "utf8");
  assert.doesNotMatch(view, /id="rp-guide"|id="rp-faq"|rp-faq-list|rp-guide-grid/);
  assert.match(css, /App-focused customer client shell/);
  assert.match(css, /grid-template-areas:\s*"title title"\s*"topics split"\s*"footer footer"/);
  assert.match(css, /\.customer-client \.cc-fruit-headline \{\s*display: none;/);
  assert.doesNotMatch(view, /지원 번호|지원 코드|Support code/);
  assert.doesNotMatch(view, /cc-code-panel|customer-client-code/);
  assert.match(css, /\.customer-client \.cc-request \{\s*flex: 1;/);
  assert.match(css, /\.customer-client \.cc-permissions \{\s*gap: 8px;/);
  assert.match(view, /data-testid="customer-return-support"/);
  assert.doesNotMatch(view, /cc-footer-link/);
  assert.match(view, /data-testid="customer-lang-toggle"/);
  assert.match(view, /data-testid="customer-theme-toggle"/);
  assert.doesNotMatch(view, /className="cc-lang"/);
  const app = readFileSync(new URL("../scripts/customer.swift", import.meta.url), "utf8");
  assert.match(app, /ReteCustomerWindowSize/);
  assert.match(app, /savedWindowSize\(\)/);
  assert.match(app, /windowDidResize/);
  assert.match(app, /applicationWillTerminate/);
  assert.match(app, /applicationIconImage/);
  const build = readFileSync(new URL("../scripts/build-customer-macos.sh", import.meta.url), "utf8");
  assert.match(build, /customer-icon\.png/);
  assert.match(build, /iconutil -c icns/);
  assert.match(build, /AppIcon\.icns/);
  assert.match(build, /CFBundleIconFile/);
});
