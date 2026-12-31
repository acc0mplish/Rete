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
};

export const SUPPORT_TOPICS = ["apple", "banana", "peach", "grape", "pineapple"] as const;
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];

const TICKET_KEY_STORAGE = "rete.support.ticket.key.v1";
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
      if (typeof stored === "string" && stored.length > 0) return stored;
    } catch {
      // Fall through to in-memory value.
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
      } catch {
        // In-memory fallback already holds the key for retries in this page.
      }
    }
    return existing;
  }
  const next = randomKey();
  memoryKey = next;
  const store = storage();
  try {
    store?.setItem(TICKET_KEY_STORAGE, next);
  } catch {
    // In-memory fallback holds the key for retries until this page is left.
  }
  return next;
}

export function clearKey(): void {
  memoryKey = null;
  const store = storage();
  if (store) {
    try {
      store.removeItem(TICKET_KEY_STORAGE);
    } catch {
      // Nothing else to clear.
    }
  }
}

/** Sends a public support ticket request. The key travels only in the JSON body. */
export async function ticket(body: object): Promise<Ticket> {
  if (typeof fetch !== "function") {
    throw new SupportTicketError("network", 0, true, "Fetch is unavailable");
  }
  let response: Response;
  try {
    response = await fetch(TICKET_ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new SupportTicketError("network", 0, true, "The request could not be confirmed");
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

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
