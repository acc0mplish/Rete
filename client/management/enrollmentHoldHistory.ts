import type { InventoryError } from "../src/components/management/contracts.ts";
import type { EnrollmentHoldHistory, EnrollmentHoldInventory } from "../src/components/management/enrollmentHoldTypes.ts";
import { exactRecord, timestamp } from "./batchValidation.ts";
import { validCount } from "./groupHealth.ts";
import { parseTrustRolloutJson } from "./trustRollout.ts";

const HISTORY_FIELDS = ["scopeRevision", "sequence", "events"];
const EVENT_FIELDS = ["sequence", "action", "changedAt", "approved", "proofs", "codes"];
const HISTORY_LIMIT = 20;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function validRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function validHistory(value: unknown): value is EnrollmentHoldHistory {
  if (!exactRecord(value, HISTORY_FIELDS)) return false;
  const { scopeRevision, sequence, events } = value;
  if (!validRevision(scopeRevision) || !validCount(sequence) || !Array.isArray(events) ||
      events.length !== Math.min(sequence, HISTORY_LIMIT)) return false;

  return events.every((event: unknown, index) => {
    const expected = sequence - index;
    return exactRecord(event, EVENT_FIELDS) && event.sequence === expected &&
      event.action === (expected % 2 === 1 ? "pause" : "resume") &&
      Number.isFinite(timestamp(event.changedAt)) &&
      validCount(event.approved) && validCount(event.proofs) && validCount(event.codes);
  });
}

export function enrollmentHoldHistoryRequest(
  api: string,
  requestOptions: RequestInit,
  responseError: (status: number, code: unknown) => InventoryError,
): NonNullable<EnrollmentHoldInventory["getEnrollmentHoldHistory"]> {
  return async ({ scopeRevision, signal }) => {
    signal.throwIfAborted();
    if (!validRevision(scopeRevision)) return { ok: false, error: { status: 400, code: "invalid-query" } };

    const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
    try {
      const response = await fetch(api + "/enrollment-hold/history", { ...requestOptions, headers, signal });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status !== 401 && response.status !== 403) signal.throwIfAborted();
        return { ok: false, error: responseError(response.status, undefined) };
      }
      const data = parseTrustRolloutJson(await response.text());
      signal.throwIfAborted();
      if (!validHistory(data)) return UNAVAILABLE;
      if (data.scopeRevision !== scopeRevision) return { ok: false, error: responseError(403, undefined) };
      return { ok: true, data };
    } catch {
      signal.throwIfAborted();
      return UNAVAILABLE;
    }
  };
}
