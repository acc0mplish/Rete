import type {
  PolicyAction, PolicyDraft, PolicyPreview, PolicyPreviewModule, ScopeRevision,
} from "../src/components/management/contracts.ts";

const GROUP_ID = /^[0-9a-f]{64}$/;
const ACTIONS = ["deny", "approval_required", "allow"] as const satisfies readonly PolicyAction[];
const ITEM_KEYS = [
  "id", "generation", "groupId", "organization", "group", "device", "proposed", "conflict", "local", "effective",
];
const OBSERVED_ITEM_KEYS = [...ITEM_KEYS, "observation"];

function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validObservation(item: Record<string, unknown>, module: PolicyPreviewModule): boolean {
  if (!Object.hasOwn(item, "observation")) return item.local === "unknown" && item.effective === "unknown";
  if (module === "session.view-only") return false;
  const observation = item.observation;
  if ((item.local !== "allow" && item.local !== "deny") ||
      !ACTIONS.some(action => action === item.effective) ||
      (item.local === "deny" && item.effective !== "deny") ||
      !hasKeys(observation, ["version", "receivedAt"]) ||
      typeof observation.version !== "number" ||
      !Number.isSafeInteger(observation.version) || observation.version < 1) return false;

  const receivedAt = observation.receivedAt;
  if (typeof receivedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(receivedAt)) return false;
  const time = Date.parse(receivedAt);
  return Number.isFinite(time) &&
    new Date(time).toISOString() === (receivedAt.includes(".") ? receivedAt : receivedAt.replace("Z", ".000Z"));
}

export function validPolicyPreview(
  data: unknown, draft: PolicyDraft, scopeRevision: ScopeRevision,
): data is PolicyPreview {
  if (!hasKeys(data, ["scopeRevision", "module", "items"]) || data.scopeRevision !== scopeRevision ||
      (data.module !== "terminal" && data.module !== "clipboard.text-image" && data.module !== "session.view-only") ||
      data.module !== draft.module ||
      !Array.isArray(data.items) || data.items.length !== draft.targets.length ||
      data.items.length < 1 || data.items.length > 100) return false;

  const seen = new Set<string>();
  let matchedGroup = false;
  let matchedDevice = false;
  for (const [index, item] of data.items.entries()) {
    if ((!hasKeys(item, ITEM_KEYS) && !hasKeys(item, OBSERVED_ITEM_KEYS)) ||
        typeof item.id !== "string" || item.id !== draft.targets[index].id || seen.has(item.id) ||
        typeof item.generation !== "number" || !Number.isSafeInteger(item.generation) || item.generation < 1 ||
        (item.groupId !== null && (typeof item.groupId !== "string" || !GROUP_ID.test(item.groupId))) ||
        item.organization !== draft.organization || !validObservation(item, data.module)) {
      return false;
    }
    seen.add(item.id);
    const group = draft.group?.id === item.groupId ? draft.group : null;
    const device = draft.device?.id === item.id ? draft.device : null;
    if (item.group !== (group?.action ?? null) || item.device !== (device?.action ?? null)) return false;
    matchedGroup ||= group !== null;
    matchedDevice ||= device !== null;

    const actions = new Set([draft.organization, group?.action, device?.action]);
    actions.delete(undefined);
    const strongest = ACTIONS.find(action => actions.has(action));
    if (strongest === undefined || item.proposed !== strongest || item.conflict !== (actions.size > 1)) {
      return false;
    }
  }
  return (draft.group === null || matchedGroup) && (draft.device === null || matchedDevice);
}
