import { organizationAccessMaxAge } from "../organizationAccess.ts";

export type WorkspaceDuty = {
  organizationId: "synthetic-org";
  principalId: string;
  scopeRevision: string;
  duty: "admin" | "roster" | "devices";
  directorySyncedAt: number;
};

const path = "/synthetic/organization/duties";
const timeoutMs = 5000;
const maxBytes = 1024;
const fields = ["organizationId", "principalId", "scopeRevision", "duty", "directorySyncedAt"] as const;
const principals = { admin: "admin", roster: "roster-admin", devices: "device-reader" } as const;

function validRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 32 && /^[0-9a-f]{32}$/.test(value);
}

function dutyFields(value: unknown): unknown[] {
  try {
    if (value === null || typeof value !== "object") throw { status: 409 };
    const prototype: unknown = Object.getPrototypeOf(value);
    if ((prototype !== Object.prototype && prototype !== null) ||
        Reflect.ownKeys(value).length !== fields.length) throw { status: 409 };
    return fields.map(field => {
      const property = Object.getOwnPropertyDescriptor(value, field);
      if (!property?.enumerable || !Object.hasOwn(property, "value")) throw { status: 409 };
      return property.value;
    });
  } catch {
    throw { status: 409 };
  }
}

export function readWorkspaceDuty(value: unknown, expectedRevision: string, now: number): WorkspaceDuty {
  const [organizationId, principalId, scopeRevision, duty, directorySyncedAt] = dutyFields(value);
  if (organizationId !== "synthetic-org" ||
      (duty !== "admin" && duty !== "roster" && duty !== "devices") ||
      principalId !== principals[duty] || !validRevision(scopeRevision) || scopeRevision !== expectedRevision ||
      typeof directorySyncedAt !== "number" || !Number.isSafeInteger(directorySyncedAt) ||
      directorySyncedAt <= 0 || !Number.isSafeInteger(now) || directorySyncedAt > now) {
    throw { status: 409 };
  }
  if (now - directorySyncedAt > organizationAccessMaxAge) throw { status: 410 };
  return Object.freeze({ organizationId, principalId: principals[duty], scopeRevision, duty, directorySyncedAt });
}

function fixtureOrigin(): string {
  if (typeof window === "undefined" || window.top !== window || !window.isSecureContext) throw { status: 0 };
  const origin = window.location.origin;
  const match = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
  if (!match || match[0] !== origin || Number(match[1]) > 65535 || window.origin !== origin) throw { status: 0 };
  return origin;
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  const length = response.headers.get("content-length");
  if (!response.body || response.bodyUsed ||
      response.headers.get("content-type") !== "application/json" ||
      response.headers.get("cache-control") !== "no-store" ||
      (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > maxBytes))) {
    throw { status: 409 };
  }

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(maxBytes);
    let received = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.byteLength > maxBytes - received) throw { status: 409 };
      bytes.set(value, received);
      received += value.byteLength;
      if (value.byteLength === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, received));
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function parseDuty(body: string, revision: string): WorkspaceDuty {
  const value: unknown = JSON.parse(body);
  const values = dutyFields(value);
  // Re-serialization in contract order catches duplicate keys, escapes, and alternate number spellings.
  const canonical = Object.fromEntries(fields.map((field, index) => [field, values[index]]));
  if (JSON.stringify(canonical) !== body) throw { status: 409 };
  return readWorkspaceDuty(value, revision, Date.now());
}

export async function loadWorkspaceDuty(revision: string, signal: AbortSignal): Promise<WorkspaceDuty> {
  if (!validRevision(revision)) throw { status: 409 };
  const origin = fixtureOrigin();
  const url = origin + path;
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let response: Response | undefined;
  try {
    try {
      requestSignal.throwIfAborted();
      response = await window.fetch(url, {
        method: "POST",
        mode: "cors",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: requestSignal,
        headers: { "X-Rete-Workspace-Action": "duties", "X-Rete-Session-Revision": revision },
      });
      requestSignal.throwIfAborted();
      if (response.redirected || response.url !== url || fixtureOrigin() !== origin) throw { status: 0 };
    } catch {
      throw { status: 0 };
    }
    if (response.status !== 200) throw { status: response.status };

    let body: string;
    try {
      body = await readBody(response, requestSignal);
    } catch {
      throw { status: requestSignal.aborted ? 0 : 409 };
    }
    if (requestSignal.aborted || fixtureOrigin() !== origin) throw { status: 0 };
    try {
      return parseDuty(body, revision);
    } catch (error) {
      if (error instanceof SyntaxError) throw { status: 409 };
      throw error;
    }
  } finally {
    try {
      void response?.body?.cancel().catch(() => {});
    } catch {
      // Cleanup must preserve the request outcome.
    }
  }
}
