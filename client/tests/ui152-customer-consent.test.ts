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
  ticket as sendSupportTicket,
} from "../src/lib/supportTicket.ts";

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

    // The support code and ticket permissions come from the validated server payload.
    const serverTicket = {
      id: "ticket-1",
      topic: "apple",
      state: "waiting",
      version: 1,
      createdAt: T0,
      expiresAt: T0 + 60_000,
      ownerId: null,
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
    });
    assert.equal(issued.code, "48291307", "the displayed code must be the server-issued code");
    assert.deepEqual(issued.permissions, permissionPayload, "ticket permissions are the server's");
    assert.equal(captured.body?.action, "issue");
    assert.equal(captured.body?.key, "tab-key");

    globalThis.fetch = (async () =>
      jsonResponse({ ticket: { ...serverTicket, code: null, codeExpiresAt: null } })) as unknown as typeof fetch;
    const unissued = await sendSupportTicket({ action: "create", key: "tab-key" });
    assert.equal(unissued.code, null, "no local code is fabricated before the server issues one");

    globalThis.fetch = (async () =>
      jsonResponse({ ticket: { ...serverTicket, code: undefined } })) as unknown as typeof fetch;
    await assert.rejects(
      () => sendSupportTicket({ action: "status", key: "tab-key" }),
      "a malformed server ticket must not be trusted as an issued code",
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
  assert.match(view, /const canCreateTicket = supportEnabled && !ticketLive && ticketBusy === null;/);
  assert.match(
    view,
    /const grantedTicketLabels = supportTicket\s*\?\s*PERMISSION_KEYS\.filter\(\(key\) => supportTicket\.permissions\[key\]\)\.map\(\s*\(key\) => copy\.permissions\[key\]\.shortLabel,\s*\)\s*:\s*\[\];/,
  );
  assert.match(
    view,
    /data-testid="customer-permissions"[\s\S]{0,120}?data-granted=\{\s*supportEnabled && grantedTicketLabels\.length > 0 \? "true" : "false"\s*\}/,
  );

  // The customer client sends the request and selected permissions; it does not
  // display a support number for the customer to read aloud.
  assert.doesNotMatch(view, /customer-client-code|customer-client-copy-code|customer-client-refresh-code|customer-code-expiry/);
  assert.doesNotMatch(view, /ticketCode|codeExpired|canIssueCode/);
  assert.doesNotMatch(view, /지원 번호|지원 코드|Support code/);
  assert.match(view, /setSupportTicket\(created\)/);
  assert.match(view, /setSupportTicket\(issued\)/);
  const issueCalls =
    view.match(
      /const issued = await sendSupportTicket\(\{\s*action: "issue",\s*key,\s*permissions: toSupportPermissions\(consent\.permissions\),\s*\}\);/g,
    ) ?? [];
  assert.equal(issueCalls.length, 1, "sending a request attaches the selected permissions to the ticket");

  // Connected permission display is exact: only permissions on the server ticket are
  // listed, with their fixed labels, and never the local draft selection.
  assert.match(view, /supportEnabled && grantedTicketLabels\.length > 0 && \(/);
  assert.match(view, /\$\{copy\.grantedForTicketPrefix\}: \$\{grantedTicketLabels\.join\(" · "\)\}/);
  assert.match(
    view,
    /supportEnabled && grantedTicketLabels\.length > 0\s*\?\s*copy\.permissionsBadgeGranted\s*:\s*copy\.permissionsBadge/,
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
  assert.match(view, /onSupport\(selectedFruit, lang\)/);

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
