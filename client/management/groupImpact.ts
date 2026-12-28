import type {
  GroupImpactCounts, GroupImpactPage, GroupImpactRequest, Inventory, InventoryError, LiveInventoryRequest,
} from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";

const COUNT_KEYS = ["inventory", "policy", "watches"] as const;
const ITEM_KEYS = ["id", "editVersion", "before", "changed"] as const;
const SHARE_ITEM_KEYS = [...ITEM_KEYS, "teamShares"] as const;
const MAX_TEAM_SHARES = 100;
const INVALID = { ok: false, error: { status: 400, code: "invalid-assignment" } } as const;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function validRequest(value: unknown): value is GroupImpactRequest {
  if (!exactRecord(value, ["targets", "group"])) return false;
  const { targets, group } = value;
  if (group !== null && (typeof group !== "string" || !group || group !== group.trim().normalize("NFC") ||
      /[\p{Cc}\p{Cs}]/u.test(group) || [...group].length > 64)) return false;
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 100) return false;
  const ids = new Set<string>();
  for (const target of targets) {
    if (!exactRecord(target, ["id", "editVersion"]) ||
        typeof target.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(target.id) ||
        ids.has(target.id) || typeof target.editVersion !== "string" ||
        !/^[0-9a-f]{64}$/.test(target.editVersion)) return false;
    ids.add(target.id);
  }
  return true;
}

function validCounts(value: unknown): value is GroupImpactCounts {
  if (!exactRecord(value, COUNT_KEYS)) return false;
  const { inventory, policy, watches } = value;
  return validCount(inventory) && validCount(policy) && validCount(watches) && inventory + policy + watches <= 32;
}

function validPage(
  value: unknown, request: GroupImpactRequest, revision: string, includeTeamShares: boolean,
): value is GroupImpactPage {
  if (!exactRecord(value, ["scopeRevision", "asOf", "siteId", "group", "after", "items"])) return false;
  const { scopeRevision, asOf, siteId, group, after, items } = value;
  if (scopeRevision !== revision || !validTimestamp(asOf) ||
      typeof siteId !== "string" || !siteId.trim() ||
      group !== request.group || !validCounts(after) || (group === null && COUNT_KEYS.some(key => after[key] !== 0)) ||
      !Array.isArray(items) || items.length !== request.targets.length) return false;

  const itemKeys = includeTeamShares ? SHARE_ITEM_KEYS : ITEM_KEYS;
  let remainingTeamShares = MAX_TEAM_SHARES;
  return request.targets.every(({ id, editVersion }, index) => {
    const item: unknown = items[index];
    if (!exactRecord(item, itemKeys)) return false;
    if (includeTeamShares) {
      const { teamShares } = item;
      if (!validCount(teamShares) || teamShares > remainingTeamShares) return false;
      remainingTeamShares -= teamShares;
    }
    const { before, changed } = item;
    return item.id === id && item.editVersion === editVersion && typeof changed === "boolean" &&
      validCounts(before) && (changed || COUNT_KEYS.every(key => before[key] === after[key]));
  });
}

export function groupImpactPreview(
  api: string, options: RequestInit, responseError: (status: number, code: unknown) => InventoryError,
): NonNullable<Inventory<LiveInventoryRequest>["previewGroupImpact"]> {
  return async (body, { signal, scopeRevision, includeTeamShares }) => {
    signal.throwIfAborted();
    if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision) {
      return { ok: false, error: { status: 403, code: "forbidden" } };
    }
    try {
      if (!validRequest(body)) return INVALID;
      const withTeamShares = includeTeamShares === true;
      const request = {
        targets: body.targets.map(({ id, editVersion }) => ({ id, editVersion })),
        group: body.group,
      };
      const response = await fetch(api + "/group-impact", {
        ...options, method: "POST", referrerPolicy: "strict-origin", signal,
        headers: {
          Accept: "application/json", "Content-Type": "application/json",
          "X-Rete-Scope-Revision": scopeRevision,
          ...(withTeamShares ? { "X-Rete-Team-Book-Impact": "1" } : {}),
        },
        body: JSON.stringify(request),
      });
      const { status } = response;
      if (status === 401 || status === 403) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, error: responseError(status, undefined) };
      }
      signal.throwIfAborted();
      const data = await response.json();
      signal.throwIfAborted();
      if (status === 400 && data?.code === "invalid-assignment") return INVALID;
      if (status === 409 && data?.code === "stale-assignment") {
        return { ok: false, error: { status, code: "stale-assignment" } };
      }
      if (status === 404 && data?.code === "not-found") {
        return { ok: false, error: responseError(status, undefined) };
      }
      return status === 200 && validPage(data, request, scopeRevision, withTeamShares)
        ? { ok: true, data } : UNAVAILABLE;
    } catch {
      signal.throwIfAborted();
      return UNAVAILABLE;
    }
  };
}
