import type { InventoryError } from "../src/components/management/contracts.ts";
import type { EnrollmentHold, EnrollmentHoldInventory } from "../src/components/management/enrollmentHoldTypes.ts";
import { parseTrustRolloutJson } from "./trustRollout.ts";

const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const INVALID = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
const FIELDS = ["scopeRevision", "revision", "paused", "sequence", "approved", "proofs", "codes", "changedAt"];

function validRevision(value: unknown): boolean {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

function validEnrollmentHold(value: unknown): value is EnrollmentHold {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== FIELDS.length || !FIELDS.every(key => Object.hasOwn(value, key))) {
    return false;
  }
  const { scopeRevision, revision, paused, sequence, approved, proofs, codes, changedAt } =
    value as Record<string, unknown>;
  return validRevision(scopeRevision) && validRevision(revision)
    && validCount(sequence) && paused === (sequence % 2 === 1)
    && validCount(approved) && validCount(proofs) && validCount(codes)
    && (!paused || (approved === 0 && proofs === 0 && codes === 0))
    && (sequence === 0 ? changedAt === null : validTimestamp(changedAt));
}

export function enrollmentHoldMethods(
  api: string,
  requestOptions: RequestInit,
  responseError: (status: number, code: unknown) => InventoryError,
): EnrollmentHoldInventory {
  type Read = NonNullable<EnrollmentHoldInventory["getEnrollmentHold"]>;
  type Change = NonNullable<EnrollmentHoldInventory["changeEnrollmentHold"]>;
  type Request = Parameters<Read>[0];
  type Command = Parameters<Change>[0];

  function send(request: Request): ReturnType<Read>;
  function send(request: Request, command: Command): ReturnType<Change>;
  async function send({ scopeRevision, signal }: Request, command?: Command): ReturnType<Change> {
    signal.throwIfAborted();
    if (!validRevision(scopeRevision)) return INVALID;

    const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
    const options: RequestInit = { ...requestOptions, headers, signal };
    const change = command && { action: command.action, revision: command.revision, sequence: command.sequence };
    if (change) {
      const { action, revision, sequence } = change;
      if ((action !== "pause" && action !== "resume") || !validRevision(revision) || !validCount(sequence)) {
        return INVALID;
      }
      headers.set("Content-Type", "application/json");
      options.method = "POST";
      options.referrerPolicy = "strict-origin";
      options.body = JSON.stringify({ action, revision });
    }

    try {
      const response = await fetch(api + "/enrollment-hold", options);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        // The caller decides whether an authorization error still applies to its session.
        if (response.status !== 401 && response.status !== 403) signal.throwIfAborted();
        if (change && response.status === 409) {
          return { ok: false, error: { status: 409, code: "stale-review" } };
        }
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data = parseTrustRolloutJson(await response.text());
      signal.throwIfAborted();
      if (!validEnrollmentHold(data)) return UNAVAILABLE;
      if (data.scopeRevision !== scopeRevision) return { ok: false, error: responseError(403, undefined) };
      if (change && (data.paused !== (change.action === "pause")
        || data.sequence !== change.sequence + 1 || data.revision === change.revision)) {
        return UNAVAILABLE;
      }
      return { ok: true, data };
    } catch {
      signal.throwIfAborted();
      return UNAVAILABLE;
    }
  }

  return {
    getEnrollmentHold: request => send(request),
    changeEnrollmentHold: (command, request) => send(request, command),
  };
}
