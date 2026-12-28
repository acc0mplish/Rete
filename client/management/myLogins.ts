import type { Inventory, InventoryError, LiveInventoryRequest, MyLoginsPage } from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";
import { SESSION_REVISION_HEADER, validSessionRevision } from "./sessionIdentity.ts";

const FIELDS = ["scopeRevision", "revision", "startedAt", "otherCount", "latestOtherAt", "revokedCount"];
const LOGINS_REVISION_HEADER = "X-Rete-Logins-Revision";
const INVALID = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
const FORBIDDEN = { ok: false, error: { status: 403, code: "forbidden" } } as const;
const STALE = { ok: false, error: { status: 409, code: "stale-logins" } } as const;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function validScope(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function validPage(value: unknown): value is MyLoginsPage {
  if (!exactRecord(value, FIELDS)) return false;
  const { scopeRevision, revision, startedAt, otherCount, latestOtherAt, revokedCount } = value;
  return validScope(scopeRevision) &&
    typeof revision === "string" && revision.length === 64 && /^[0-9a-f]{64}$/.test(revision) &&
    validTimestamp(startedAt) && validCount(otherCount) && otherCount <= 4095 &&
    (otherCount === 0 ? latestOtherAt === null : validTimestamp(latestOtherAt)) &&
    validCount(revokedCount) && revokedCount <= 4095;
}

export function myLoginsRequest(
  api: string, options: RequestInit, responseError: (status: number, code: unknown) => InventoryError,
): NonNullable<Inventory<LiveInventoryRequest>["myLogins"]> {
  return async (expected, { scopeRevision, sessionRevision, signal }) => {
    signal.throwIfAborted();
    if (!validScope(scopeRevision)) return FORBIDDEN;
    if (!validSessionRevision(sessionRevision)) return INVALID;

    try {
      if (expected !== null && (!validPage(expected) || expected.revokedCount !== 0)) return INVALID;
      const snapshot = expected === null ? null : { ...expected };
      if (snapshot !== null && snapshot.scopeRevision !== scopeRevision) return FORBIDDEN;
      if (snapshot?.otherCount === 0) return STALE;

      const headers = new Headers({
        Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision,
        [SESSION_REVISION_HEADER]: sessionRevision,
      });
      if (snapshot !== null) headers.set(LOGINS_REVISION_HEADER, snapshot.revision);
      const response = await fetch(api + "/my-logins", {
        ...options, headers, signal, method: snapshot === null ? "GET" : "POST",
        referrerPolicy: "strict-origin",
      });
      const { status } = response;
      if (status === 401 || status === 403) {
        const body = await response.json().catch(() => null);
        return { ok: false, error: responseError(status, body?.code) };
      }
      if (status === 409) {
        const body = await response.json();
        signal.throwIfAborted();
        return body?.code === "stale-logins" ? STALE : UNAVAILABLE;
      }
      if (status !== 200) {
        void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
        return { ok: false, error: responseError(status, undefined) };
      }

      const page: unknown = await response.json();
      signal.throwIfAborted();
      if (!validPage(page)) return UNAVAILABLE;
      if (page.scopeRevision !== scopeRevision) return FORBIDDEN;
      const matches = snapshot === null ? page.revokedCount === 0 :
        page.startedAt === snapshot.startedAt && page.revision !== snapshot.revision &&
        page.otherCount === 0 && page.revokedCount === snapshot.otherCount;
      return matches ? { ok: true, data: page } : UNAVAILABLE;
    } catch {
      signal.throwIfAborted();
      return UNAVAILABLE;
    }
  };
}
