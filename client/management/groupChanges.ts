import type {
  GroupChangeField, GroupChangesPage, GroupChangesQuery,
} from "../src/components/management/contracts.ts";
import { exactRecord, groupScopeParams, validTimestamp } from "./groupHealth.ts";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_SIZE = 20;
const PAGE_KEYS = ["scopeRevision", "asOf", "siteId", "groupId", "field", "device", "hasMore", "items"];
const ITEM_KEYS = ["id", "generation", "actorId", "receivedAt", "fields"];
const CHANGE_FIELDS: ReadonlySet<unknown> = new Set<GroupChangeField>(["alias", "group", "owner", "tags"]);

function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

export function groupChangesPath({ siteId, groupId, field, device }: GroupChangesQuery): string | null {
  const params = groupScopeParams({ siteId, groupId });
  if (params === null ||
      (field !== null && !CHANGE_FIELDS.has(field)) ||
      (device !== null && !validId(device))) return null;
  if (field !== null) params.set("field", field);
  if (device !== null) params.set("device", device);
  return "/group-changes?" + params;
}

function validItem(value: unknown, { device, field }: GroupChangesQuery): boolean {
  if (!exactRecord(value, ITEM_KEYS)) return false;
  const { id, generation, actorId, receivedAt, fields } = value;
  return validId(id) && (device === null || id === device) && validId(actorId) &&
    typeof generation === "number" && Number.isSafeInteger(generation) && generation > 0 &&
    validTimestamp(receivedAt) && Array.isArray(fields) && fields.length > 0 &&
    fields.length <= CHANGE_FIELDS.size && fields.every(key => CHANGE_FIELDS.has(key)) &&
    new Set(fields).size === fields.length && (field === null || fields.includes(field));
}

export function validGroupChangesPage(value: unknown, query: GroupChangesQuery): value is GroupChangesPage {
  if (!exactRecord(value, PAGE_KEYS)) return false;
  const { scopeRevision, asOf, siteId, groupId, field, device, hasMore, items } = value;
  return typeof scopeRevision === "string" && scopeRevision !== "" && scopeRevision.trim() === scopeRevision &&
    validTimestamp(asOf) && siteId === query.siteId && groupId === query.groupId &&
    field === query.field && device === query.device && typeof hasMore === "boolean" &&
    Array.isArray(items) && items.length <= PAGE_SIZE && (!hasMore || items.length === PAGE_SIZE) &&
    items.every(item => validItem(item, query));
}
