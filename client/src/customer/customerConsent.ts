// Request-scoped customer consent selection for the customer client.
//
// The support UI contract (integration/management/support-ui-contract.md) does
// not yet provide a production customer request or consent endpoint. This
// module therefore keeps the customer's explicit permission selection local,
// attaches a frozen snapshot to one local request draft, and clears it on
// cancel, expiry, topic change and leave. It never issues a support code and
// never marks consent as granted or delivered.

export type CustomerPermissionKey =
  | "allowViewScreen"
  | "allowMouseKeyboard"
  | "allowFileClipboard"
  | "enablePrivacyScreen";

export type CustomerPermissions = Record<CustomerPermissionKey, boolean>;

export type CustomerTopic = "apple" | "banana" | "peach" | "grape" | "pineapple";

export const CUSTOMER_PERMISSION_KEYS: readonly CustomerPermissionKey[] = [
  "allowViewScreen",
  "allowMouseKeyboard",
  "allowFileClipboard",
  "enablePrivacyScreen",
];

export const NO_CUSTOMER_PERMISSIONS: Readonly<CustomerPermissions> = Object.freeze({
  allowViewScreen: false,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
});

// Local UI-only lifetime for a request draft, matching the synthetic consent
// request lifetime in integration/management/registry/support-consent.mjs.
// This is not a server-issued deadline and grants nothing by itself.
export const CUSTOMER_CONSENT_LIFETIME_MS = 60_000;

export interface CustomerConsentRequest {
  // Local monotonic draft identifier, never displayed as a support code.
  readonly id: number;
  readonly topic: CustomerTopic;
  readonly permissions: readonly CustomerPermissionKey[];
  readonly startedAt: number;
  readonly expiresAt: number;
}

export interface CustomerConsentState {
  readonly permissions: CustomerPermissions;
  readonly request: CustomerConsentRequest | null;
  readonly nextRequestId: number;
}

function emptyPermissions(): CustomerPermissions {
  return { ...NO_CUSTOMER_PERMISSIONS };
}

export function createCustomerConsentState(): CustomerConsentState {
  return { permissions: emptyPermissions(), request: null, nextRequestId: 1 };
}

export function customerPermissionSnapshot(
  permissions: CustomerPermissions,
): readonly CustomerPermissionKey[] {
  return CUSTOMER_PERMISSION_KEYS.filter((key) => permissions[key]);
}

/**
 * Toggle one explicit permission while preserving the UI dependency:
 * remote control implies screen viewing, and clearing screen viewing clears
 * remote control. Any change ends an active request draft instead of widening
 * the scope of a request that was already started.
 */
export function toggleCustomerPermission(
  state: CustomerConsentState,
  key: CustomerPermissionKey,
): CustomerConsentState {
  const next: CustomerPermissions = { ...state.permissions, [key]: !state.permissions[key] };
  if (key === "allowMouseKeyboard" && next.allowMouseKeyboard) {
    next.allowViewScreen = true;
  }
  if (key === "allowViewScreen" && !next.allowViewScreen) {
    next.allowMouseKeyboard = false;
  }
  return {
    permissions: next,
    request: null,
    nextRequestId: state.nextRequestId,
  };
}

/**
 * Start a local request draft for the selected topic. The draft freezes only
 * the permissions the customer selected at this moment. Starting another
 * draft replaces the previous one with a new identifier, so the earlier scope
 * cannot be reused.
 */
export function beginCustomerRequest(
  state: CustomerConsentState,
  topic: CustomerTopic,
  now: number,
  lifetimeMs: number = CUSTOMER_CONSENT_LIFETIME_MS,
): CustomerConsentState {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RangeError("Invalid consent timestamp");
  }
  if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0) {
    throw new RangeError("Invalid consent lifetime");
  }
  const request: CustomerConsentRequest = {
    id: state.nextRequestId,
    topic,
    permissions: customerPermissionSnapshot(state.permissions),
    startedAt: now,
    expiresAt: now + lifetimeMs,
  };
  return {
    permissions: { ...state.permissions },
    request,
    nextRequestId: state.nextRequestId + 1,
  };
}

export function isCustomerRequestExpired(
  request: CustomerConsentRequest | null,
  now: number,
): boolean {
  return request !== null && now >= request.expiresAt;
}

/**
 * Clear the selection and end the active draft when its local lifetime has
 * elapsed. Returns the same state when nothing has expired.
 */
export function expireCustomerConsent(
  state: CustomerConsentState,
  now: number,
): CustomerConsentState {
  if (!isCustomerRequestExpired(state.request, now)) return state;
  return {
    permissions: emptyPermissions(),
    request: null,
    nextRequestId: state.nextRequestId,
  };
}

/**
 * Invalidate the active request scope and every selected permission. Used for
 * cancel, topic change and leaving the client; re-entry starts empty, so a
 * reconnecting customer never inherits or grows earlier permissions.
 */
export function invalidateCustomerConsent(state: CustomerConsentState): CustomerConsentState {
  const alreadyEmpty =
    state.request === null &&
    CUSTOMER_PERMISSION_KEYS.every((key) => !state.permissions[key]);
  if (alreadyEmpty) return state;
  return {
    permissions: emptyPermissions(),
    request: null,
    nextRequestId: state.nextRequestId,
  };
}

export function cancelCustomerRequest(state: CustomerConsentState): CustomerConsentState {
  return invalidateCustomerConsent(state);
}

export function changeCustomerTopic(
  state: CustomerConsentState,
  previousTopic: CustomerTopic,
  nextTopic: CustomerTopic,
): CustomerConsentState {
  if (previousTopic === nextTopic) return state;
  return invalidateCustomerConsent(state);
}
