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

test("customer client wires local consent invalidation without inventing endpoints or support codes", () => {
  const view = readFileSync(new URL("../src/customer/CustomerView.tsx", import.meta.url), "utf8");
  const consent = readFileSync(new URL("../src/customer/customerConsent.ts", import.meta.url), "utf8");

  // Existing unavailable issuance UI stays fail-closed until a real contract exists.
  assert.match(view, /data-testid="customer-client-copy-code"[\s\S]{0,160}?\bdisabled\b/);
  assert.match(view, /data-testid="customer-client-refresh-code"[\s\S]{0,160}?\bdisabled\b/);
  assert.match(view, /data-testid="customer-client-code"[\s\S]{0,160}?data-state="unavailable"/);
  assert.match(view, /data-testid="customer-permissions"[\s\S]{0,160}?data-granted="false"/);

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
  assert.match(view, /onSupport\(selectedFruit, lang\)/);

  // No disconnected API wrapper or generated support code is introduced.
  for (const source of [view, consent]) {
    assert.doesNotMatch(source, /\/api\//);
    assert.doesNotMatch(source, /\bfetch\s*\(/);
    assert.doesNotMatch(source, /XMLHttpRequest/);
    assert.doesNotMatch(source, /randomUUID|Math\.random/);
  }
});
