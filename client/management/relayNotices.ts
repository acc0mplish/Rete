import type { InventoryError } from "../src/components/management/contracts.ts";
import type {
  RelayNoticeInventory, RelayNoticeRequest, RelayNoticeResult, RelayNoticeTarget,
} from "../src/components/management/relayNoticeTypes.ts";
import {
  validRelayNoticeAck, validRelayNoticePage, validRelayNoticeQuery, validRelayNoticeScope,
  validRelayNoticeSummary, validRelayNoticeTarget,
} from "./relayNoticeValidation.ts";
import { relayOwnerMethods } from "./relayOwners.ts";

const INVALID = { ok: false, error: { status: 400, code: "invalid-query" } } as const;
const FORBIDDEN = { ok: false, error: { status: 403, code: "forbidden" } } as const;
const STALE = { ok: false, error: { status: 409, code: "stale-review" } } as const;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function relayNoticeMethods(
  api: string, options: RequestInit, responseError: (status: number, code: unknown) => InventoryError,
): Required<RelayNoticeInventory> {
  const path = api + "/relay-notices";

  async function send<T extends { readonly scopeRevision: string }>(
    url: string, { scopeRevision, signal }: RelayNoticeRequest,
    validate: (value: unknown) => value is T, allowStale: boolean, body?: RelayNoticeTarget,
  ): Promise<RelayNoticeResult<T>> {
    signal?.throwIfAborted();
    if (!validRelayNoticeScope(scopeRevision)) return FORBIDDEN;

    try {
      const headers = new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": scopeRevision });
      const init: RequestInit = { ...options, headers, signal };
      if (body !== undefined) {
        headers.set("Content-Type", "application/json");
        init.method = "POST";
        init.referrerPolicy = "strict-origin";
        init.body = JSON.stringify(body);
      }
      const response = await fetch(url, init);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        // Access errors remain observable after the caller closes the panel.
        if (response.status !== 401 && response.status !== 403) signal?.throwIfAborted();
        if (response.status === 409 && allowStale) return STALE;
        return { ok: false, error: responseError(response.status, undefined) };
      }

      const data: unknown = await response.json();
      signal?.throwIfAborted();
      if (!validate(data)) return UNAVAILABLE;
      return data.scopeRevision === scopeRevision ? { ok: true, data } : FORBIDDEN;
    } catch {
      signal?.throwIfAborted();
      return UNAVAILABLE;
    }
  }

  return {
    ...relayOwnerMethods(api + "/relay-owners", (url, request, validate, body) =>
      send(url, request, validate, true, body)),
    getRelayNotices(request) {
      return send(path, request, validRelayNoticeSummary, false);
    },
    async getRelayNoticeDevices(query, request) {
      request.signal?.throwIfAborted();
      if (!validRelayNoticeQuery(query)) return INVALID;
      const { pool, revision, offset } = query;
      const snapshot = { pool, revision, offset };
      const params = new URLSearchParams({ pool: String(pool), revision, offset: String(offset) });
      return send(path + "?" + params, request, value => validRelayNoticePage(value, snapshot), true);
    },
    async ackRelayNotice(target, request) {
      request.signal?.throwIfAborted();
      if (!validRelayNoticeTarget(target)) return INVALID;
      const { pool, revision } = target;
      const snapshot = { pool, revision };
      return send(path, request, value => validRelayNoticeAck(value, snapshot), true, snapshot);
    },
  };
}
