// Shared browser helper for the public support ticket API.
// The per-ticket secret key lives only in sessionStorage for this tab and is
// never placed in a URL. Names and notes are never persisted.

export type Permissions = {
  allowViewScreen: boolean;
  allowMouseKeyboard: boolean;
  allowFileClipboard: boolean;
  enablePrivacyScreen: boolean;
};

export type TicketState = "waiting" | "assigned" | "active" | "cancelled" | "closed" | "expired";

export const HOST_STATES = [
  "none",
  "starting",
  "connected",
  "stopping",
  "stopped",
  "failed",
] as const;
export type HostState = (typeof HOST_STATES)[number];

export const CONSENT_STATES = ["none", "granted", "expired", "revoked"] as const;
export type ConsentState = (typeof CONSENT_STATES)[number];

export type Ticket = {
  id: string;
  topic: string;
  state: TicketState;
  version: number;
  createdAt: number;
  expiresAt: number;
  ownerId: string | null;
  code: string | null;
  codeExpiresAt: number | null;
  permissions: Permissions;
  /** Public DTO extensions; absent on older servers and never inferred by the UI. */
  hostState?: HostState;
  hostUpdatedAt?: number | null;
  consentState?: ConsentState;
};

export function isTerminalTicketState(state: TicketState): boolean {
  return state === "cancelled" || state === "closed" || state === "expired";
}

/**
 * A terminal ticket whose host session started but has not confirmed it stopped
 * must stay pending. "failed" is never a stop confirmation; only "stopped"
 * (or a host that never started) settles the ticket.
 */
export function isTicketHostStopPending(
  ticket: Pick<Ticket, "state" | "hostState"> | null | undefined,
): boolean {
  if (!ticket || !isTerminalTicketState(ticket.state)) return false;
  return (
    ticket.hostState === "starting" ||
    ticket.hostState === "connected" ||
    ticket.hostState === "stopping" ||
    ticket.hostState === "failed"
  );
}

export const SUPPORT_TOPICS = ["apple", "banana", "peach", "grape", "pineapple"] as const;
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];

const TICKET_KEY_STORAGE = "rete.support.ticket.key.v1";
// Fixed auxiliary entry for the pending host-stop ticket ID of this tab's key.
// Only a non-reversible key fingerprint and the opaque ticket ID are stored.
const TICKET_HOST_STOP_STORAGE = "rete.support.ticket.host-stop.v1";
const TICKET_ENDPOINT = "/api/support/ticket";
const CAPABILITIES_ENDPOINT = "/api/support/capabilities";

const TICKET_STATES: readonly TicketState[] = [
  "waiting",
  "assigned",
  "active",
  "cancelled",
  "closed",
  "expired",
];

const PERMISSION_KEYS = [
  "allowViewScreen",
  "allowMouseKeyboard",
  "allowFileClipboard",
  "enablePrivacyScreen",
] as const;

export class SupportTicketError extends Error {
  code: string;
  status: number;
  /** True when the request may or may not have reached the server (safe to retry with the same key). */
  uncertain: boolean;

  constructor(code: string, status: number, uncertain = false, message?: string) {
    super(message ?? code);
    this.name = "SupportTicketError";
    this.code = code;
    this.status = status;
    this.uncertain = uncertain;
  }
}

let memoryKey: string | null = null;
// True only when the current page had to keep the key in memory because
// persistence was unavailable or setItem failed. A successful empty storage
// read then means the persisted key was removed, not that it should be
// resurrected from memory.
let memoryFallback = false;

type HostStopMarker = {
  /** Non-reversible fingerprint of the tab key owning this pending ticket. */
  k: string;
  /** Opaque pending ticket ID; no other ticket data is serialized. */
  t: string;
};
let memoryHostStop: HostStopMarker | null = null;
// True while memory holds the authoritative marker for this page because
// auxiliary storage was unavailable or its read/write/remove failed.
let memoryHostStopFallback = false;

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Binds the auxiliary marker to a key without copying the raw key secret into
// a second storage area. Collision resistance only needs to distinguish tab
// keys; it is not used for authentication.
function keyFingerprint(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0xc2b2ae35;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
    h2 ^= h2 >>> 15;
    h3 = Math.imul(h3 ^ (code ^ (i << 3)), 0xc2b2ae35);
    h3 ^= h3 >>> 13;
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h3 >>> 0).toString(16).padStart(8, "0") +
    key.length.toString(16)
  );
}

function parseHostStopMarker(raw: string | null): HostStopMarker | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.k !== "string" || parsed.k.length === 0) return null;
    if (typeof parsed.t !== "string" || parsed.t.length === 0) return null;
    return { k: parsed.k, t: parsed.t };
  } catch {
    return null;
  }
}

function readHostStopMarker(): HostStopMarker | null {
  const store = storage();
  if (!store) return memoryHostStop;
  if (memoryHostStopFallback) return memoryHostStop;
  try {
    const parsed = parseHostStopMarker(store.getItem(TICKET_HOST_STOP_STORAGE));
    memoryHostStop = parsed;
    return parsed;
  } catch {
    return memoryHostStop;
  }
}

function writeHostStopMarker(marker: HostStopMarker): void {
  memoryHostStop = marker;
  const store = storage();
  if (store) {
    try {
      store.setItem(TICKET_HOST_STOP_STORAGE, JSON.stringify(marker));
      memoryHostStopFallback = false;
      return;
    } catch {
      // In-memory fallback holds the marker for this page.
    }
  }
  memoryHostStopFallback = true;
}

function clearHostStopMarker(): void {
  memoryHostStop = null;
  const store = storage();
  if (!store) {
    memoryHostStopFallback = false;
    return;
  }
  try {
    store.removeItem(TICKET_HOST_STOP_STORAGE);
    memoryHostStopFallback = false;
  } catch {
    // Memory is already cleared; ignore unreadable storage on this page.
    memoryHostStopFallback = true;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

export function isPermissions(value: unknown): value is Permissions {
  if (!isRecord(value)) return false;
  for (const key of PERMISSION_KEYS) {
    if (typeof value[key] !== "boolean") return false;
  }
  return true;
}

export function isTicket(value: unknown): value is Ticket {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (typeof value.topic !== "string") return false;
  if (typeof value.state !== "string" || !(TICKET_STATES as readonly string[]).includes(value.state)) {
    return false;
  }
  if (!isFiniteNumber(value.version)) return false;
  if (!isFiniteNumber(value.createdAt)) return false;
  if (!isFiniteNumber(value.expiresAt)) return false;
  if (!isNullableString(value.ownerId)) return false;
  if (!isNullableString(value.code)) return false;
  if (!isNullableFiniteNumber(value.codeExpiresAt)) return false;
  if (!isPermissions(value.permissions)) return false;
  const hostState = value.hostState;
  if (
    hostState !== undefined &&
    (typeof hostState !== "string" ||
      !(HOST_STATES as readonly string[]).includes(hostState))
  ) {
    return false;
  }
  if (value.hostUpdatedAt !== undefined && !isNullableFiniteNumber(value.hostUpdatedAt)) {
    return false;
  }
  const consentState = value.consentState;
  if (
    consentState !== undefined &&
    (typeof consentState !== "string" ||
      !(CONSENT_STATES as readonly string[]).includes(consentState))
  ) {
    return false;
  }
  return true;
}

function validateTicketFromPayload(payload: unknown): Ticket {
  if (!isRecord(payload) || !isTicket(payload.ticket)) {
    throw new SupportTicketError("invalid_response", 0, false, "Unexpected support ticket response");
  }
  return payload.ticket;
}

function randomKey(): string {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new SupportTicketError("key_unavailable", 0, false, "Secure random generation is unavailable");
}

/** Fail closed: true only when the service explicitly reports enabled: true. */
export async function available(): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  try {
    const response = await fetch(CAPABILITIES_ENDPOINT, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return false;
    const payload: unknown = await response.json();
    return isRecord(payload) && payload.enabled === true;
  } catch {
    return false;
  }
}

export function readKey(): string | null {
  const store = storage();
  if (store) {
    try {
      const stored = store.getItem(TICKET_KEY_STORAGE);
      if (typeof stored === "string" && stored.length > 0) {
        memoryKey = stored;
        memoryFallback = false;
        return stored;
      }
      // A successful empty read means the persisted key is gone. Only reuse
      // memory when persistence failed for this page's key.
      return memoryFallback ? memoryKey : null;
    } catch {
      // Storage is unavailable; fall back to the same-page key for retries.
      return memoryKey;
    }
  }
  return memoryKey;
}

/** Returns the existing tab key or creates and persists a new one before any request is sent. */
export function ensureKey(): string {
  const existing = readKey();
  if (existing) {
    memoryKey = existing;
    const store = storage();
    if (store) {
      try {
        if (store.getItem(TICKET_KEY_STORAGE) !== existing) store.setItem(TICKET_KEY_STORAGE, existing);
        memoryFallback = false;
      } catch {
        // In-memory fallback already holds the key for retries in this page.
        memoryFallback = true;
      }
    } else {
      memoryFallback = true;
    }
    return existing;
  }
  const next = randomKey();
  memoryKey = next;
  // A freshly generated key must never inherit a previous key's pending stop.
  clearHostStopMarker();
  const store = storage();
  if (store) {
    try {
      store.setItem(TICKET_KEY_STORAGE, next);
      memoryFallback = false;
    } catch {
      // In-memory fallback holds the key for retries until this page is left.
      memoryFallback = true;
    }
  } else {
    memoryFallback = true;
  }
  return next;
}

export function clearKey(): void {
  memoryKey = null;
  memoryFallback = false;
  const store = storage();
  let keyCleared = true;
  if (store) {
    try {
      store.removeItem(TICKET_KEY_STORAGE);
    } catch {
      // The persisted key was not removed; keep its marker bound to it.
      keyCleared = false;
    }
  }
  if (keyCleared) clearHostStopMarker();
}

/**
 * Returns the opaque host-stop ticket ID pending for the current tab's key, or
 * null when the caller key is not the live tab key or the marker is absent or
 * belongs to another key. Never grants authority; only blocks unsafe resets.
 */
export function readHostStopId(key: string | null): string | null {
  if (typeof key !== "string" || key.length === 0) return null;
  if (readKey() !== key) return null;
  const marker = readHostStopMarker();
  if (!marker) return null;
  if (marker.k !== keyFingerprint(key)) return null;
  return marker.t.length > 0 ? marker.t : null;
}

/**
 * Binds one pending host-stop ticket ID to the current tab key. Stale writers
 * for a different live key are ignored.
 */
export function rememberHostStop(key: string, ticketId: string): void {
  if (typeof key !== "string" || key.length === 0) return;
  if (typeof ticketId !== "string" || ticketId.length === 0) return;
  if (readKey() !== key) return;
  writeHostStopMarker({ k: keyFingerprint(key), t: ticketId });
}

/**
 * Clears the pending host-stop marker only when the live key and exact ticket
 * ID still match. A stale key or another ticket on the same key cannot clear it.
 */
export function forgetHostStop(key: string, ticketId: string): void {
  if (typeof key !== "string" || key.length === 0) return;
  if (typeof ticketId !== "string" || ticketId.length === 0) return;
  if (readKey() !== key) return;
  const fingerprint = keyFingerprint(key);
  const current = readHostStopMarker();
  if (!current || current.k !== fingerprint || current.t !== ticketId) return;

  const store = storage();
  if (!store) {
    memoryHostStop = null;
    memoryHostStopFallback = false;
    return;
  }
  const usingMemoryFallback = memoryHostStopFallback;
  try {
    const stored = parseHostStopMarker(store.getItem(TICKET_HOST_STOP_STORAGE));
    if (stored && stored.k === fingerprint && stored.t !== ticketId) {
      // A different pending ticket on the same key owns the persisted marker.
      if (usingMemoryFallback) {
        memoryHostStop = null;
        memoryHostStopFallback = true;
      } else {
        memoryHostStop = stored;
        memoryHostStopFallback = false;
      }
      return;
    }
    store.removeItem(TICKET_HOST_STOP_STORAGE);
    memoryHostStop = null;
    memoryHostStopFallback = false;
  } catch {
    memoryHostStop = null;
    memoryHostStopFallback = true;
  }
}

const DEFAULT_TICKET_TIMEOUT_MS = 15000;

export type TicketRequestOptions = {
  signal?: AbortSignal;
  /** Hard bound for the whole request (fetch and body read). Timeouts are uncertain. */
  timeoutMs?: number;
};

/** Sends a public support ticket request. The key travels only in the JSON body. */
export async function ticket(body: object, options?: TicketRequestOptions): Promise<Ticket> {
  if (typeof fetch !== "function") {
    throw new SupportTicketError("network", 0, true, "Fetch is unavailable");
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new SupportTicketError("aborted", 0, false, "The request was aborted");
  }
  const requestedTimeout = options?.timeoutMs;
  const timeoutMs =
    typeof requestedTimeout === "number" && Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? requestedTimeout
      : DEFAULT_TICKET_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: ((error: SupportTicketError) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abortedError = () =>
    timedOut
      ? new SupportTicketError("timeout", 0, true, "The request timed out")
      : new SupportTicketError("aborted", 0, false, "The request was aborted");
  const onControllerAbort = () => {
    rejectAbort?.(abortedError());
  };
  controller.signal.addEventListener("abort", onControllerAbort, { once: true });
  const onExternalAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onExternalAbort, { once: true });
  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    controller.signal.removeEventListener("abort", onControllerAbort);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  };

  let response: Response;
  try {
    const init: RequestInit = {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    };
    response = await Promise.race([fetch(TICKET_ENDPOINT, init), abortPromise]);
  } catch {
    cleanup();
    if (controller.signal.aborted) throw abortedError();
    throw new SupportTicketError("network", 0, true, "The request could not be confirmed");
  }

  let payload: unknown = null;
  try {
    payload = await Promise.race([response.json(), abortPromise]);
  } catch {
    if (controller.signal.aborted) {
      cleanup();
      throw abortedError();
    }
    payload = null;
  }
  if (controller.signal.aborted) {
    cleanup();
    throw abortedError();
  }
  cleanup();

  if (!response.ok) {
    const code = isRecord(payload) && typeof payload.error === "string" && payload.error.length > 0
      ? payload.error
      : "request_failed";
    // 5xx may have happened after the server committed the change; keep the same key for retry.
    const uncertain = response.status >= 500;
    throw new SupportTicketError(code, response.status, uncertain);
  }

  return validateTicketFromPayload(payload);
}
