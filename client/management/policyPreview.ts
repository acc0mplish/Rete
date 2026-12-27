import type {
  PolicyAction, PolicyDraft, PolicyPreview, ScopeRevision,
} from "../src/components/management/contracts.ts";

const GROUP_ID = /^[0-9a-f]{64}$/;
const ACTIONS = ["deny", "approval_required", "allow"] as const satisfies readonly PolicyAction[];

function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validPolicyPreview(
  data: unknown, draft: PolicyDraft, scopeRevision: ScopeRevision,
): data is PolicyPreview {
  if (!hasKeys(data, ["scopeRevision", "module", "items"]) || data.scopeRevision !== scopeRevision ||
      (data.module !== "terminal" && data.module !== "clipboard.text-image") || data.module !== draft.module ||
      !Array.isArray(data.items) || data.items.length !== draft.targets.length ||
      data.items.length < 1 || data.items.length > 100) return false;

  const seen = new Set<string>();
  let matchedGroup = false;
  let matchedDevice = false;
  for (const [index, item] of data.items.entries()) {
    if (!hasKeys(item, [
      "id", "generation", "groupId", "organization", "group", "device", "proposed", "conflict", "local", "effective",
    ]) || typeof item.id !== "string" || item.id !== draft.targets[index].id || seen.has(item.id) ||
        typeof item.generation !== "number" || !Number.isSafeInteger(item.generation) || item.generation < 1 ||
        (item.groupId !== null && (typeof item.groupId !== "string" || !GROUP_ID.test(item.groupId))) ||
        item.organization !== draft.organization || item.local !== "unknown" || item.effective !== "unknown") {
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
