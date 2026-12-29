import type { InventoryResult, ScopeRevision } from "../src/components/management/contracts.ts";
import type { TrustRolloutInventory } from "../src/components/management/trustRolloutTypes.ts";
import {
  validTrustRolloutDevice,
  validTrustRolloutOffset, validTrustRolloutPage, validTrustRolloutScope, validTrustRolloutStatus,
} from "./trustRolloutValidation.ts";

type ScopedGet = (
  path: string, signal: AbortSignal, scopeRevision: ScopeRevision, statusOnlyAuthErrors: true,
) => Promise<InventoryResult<unknown>>;

export function parseTrustRolloutJson(raw: string): unknown {
  // Scan object keys before JSON.parse collapses duplicates. Leave grammar validation to JSON.parse.
  const objects: Set<string>[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "{") objects.push(new Set());
    else if (raw[i] === "}") objects.pop();
    else if (raw[i] === '"') {
      const start = i;
      while (++i < raw.length && raw[i] !== '"') {
        if (raw[i] === "\\") i++;
      }
      const end = i + 1;
      while (i + 1 < raw.length && /\s/.test(raw[i + 1])) i++;
      if (raw[i + 1] !== ":") continue;
      const keys = objects[objects.length - 1];
      const key: string = JSON.parse(raw.slice(start, end));
      if (!keys || keys.has(key)) throw new SyntaxError("Invalid trust rollout field");
      keys.add(key);
    }
  }
  return JSON.parse(raw);
}

export function trustRolloutRequest(get: ScopedGet): NonNullable<TrustRolloutInventory["getTrustRollout"]> {
  return async (offset, options) => {
    const { scopeRevision, signal, status, device } = options;
    signal.throwIfAborted();
    if (!validTrustRolloutOffset(offset) || !validTrustRolloutScope(scopeRevision) ||
        (status !== undefined && !validTrustRolloutStatus(status)) ||
        (device !== undefined &&
          (!validTrustRolloutDevice(device) || status !== undefined || offset !== 0 || "offset" in options))) {
      return { ok: false, error: { status: 400, code: "invalid-query" } };
    }

    const query = new URLSearchParams();
    if (offset !== 0) query.set("offset", String(offset));
    if (status !== undefined) query.set("status", status);
    if (device !== undefined) query.set("device", device);
    const search = query.toString();
    const path = search === "" ? "/trust-rollout" : "/trust-rollout?" + search;
    const result = await get(path, signal, scopeRevision, true);
    if (!result.ok) return result;
    signal.throwIfAborted();
    if (!validTrustRolloutPage(result.data, offset, status, device)) {
      return { ok: false, error: { status: 503, code: "unavailable" } };
    }
    if (result.data.scopeRevision !== scopeRevision) {
      return { ok: false, error: { status: 403, code: "forbidden" } };
    }
    return { ok: true, data: result.data };
  };
}
