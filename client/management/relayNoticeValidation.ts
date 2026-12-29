import type {
  RelayNoticeAck, RelayNoticePage, RelayNoticeQuery, RelayNoticeSummary, RelayNoticeTarget,
} from "../src/components/management/relayNoticeTypes.ts";
import { exactRecord, positiveInteger, timestamp } from "./batchValidation.ts";
import { groupScopeParams, validCount } from "./groupHealth.ts";

const TARGET_FIELDS = ["pool", "revision"];
const QUERY_FIELDS = [...TARGET_FIELDS, "offset"];
const SUMMARY_FIELDS = ["scopeRevision", "asOf", "items"];
const ITEM_FIELDS = [...TARGET_FIELDS, "affected", "unread", "lastFailureAt"];
const PAGE_FIELDS = [...SUMMARY_FIELDS, ...QUERY_FIELDS, "affected", "unread"];
const ACK_FIELDS = [...TARGET_FIELDS, "scopeRevision", "affected", "acknowledged"];
const DEVICE_FIELDS = ["id", "generation", "siteId", "state", "lastFailureAt", "acknowledged"];
const STATES: ReadonlySet<unknown> = new Set(["failed", "confirming", "unknown", "outage", "suspended"]);
const PAGE_SIZE = 20;

export function validRelayNoticeScope(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.trim() === value;
}

function validTargetFields({ pool, revision }: Record<string, unknown>): boolean {
  return positiveInteger(pool) && pool <= 65_535 &&
    typeof revision === "string" && revision.length === 64 && /^[0-9a-f]{64}$/.test(revision);
}

export function validRelayNoticeTarget(value: unknown): value is RelayNoticeTarget {
  return exactRecord(value, TARGET_FIELDS) && validTargetFields(value);
}

export function validRelayNoticeQuery(value: unknown): value is RelayNoticeQuery {
  return exactRecord(value, QUERY_FIELDS) && validTargetFields(value) &&
    validCount(value.offset) && value.offset % PAGE_SIZE === 0;
}

export function validRelayNoticeSummary(value: unknown): value is RelayNoticeSummary {
  if (!exactRecord(value, SUMMARY_FIELDS) || !validRelayNoticeScope(value.scopeRevision) ||
      !Array.isArray(value.items)) return false;
  const asOf = timestamp(value.asOf);
  if (!Number.isFinite(asOf)) return false;

  let previousPool = 0;
  for (const item of value.items) {
    if (!exactRecord(item, ITEM_FIELDS) || !validTargetFields(item) ||
        !positiveInteger(item.pool) || item.pool <= previousPool ||
        !positiveInteger(item.affected) || !validCount(item.unread) || item.unread > item.affected ||
        !(timestamp(item.lastFailureAt) <= asOf)) return false;
    previousPool = item.pool;
  }
  return true;
}

export function validRelayNoticePage(value: unknown, query: RelayNoticeQuery): value is RelayNoticePage {
  if (!exactRecord(value, PAGE_FIELDS) || !validRelayNoticeScope(value.scopeRevision) ||
      value.pool !== query.pool || value.revision !== query.revision || value.offset !== query.offset ||
      !positiveInteger(value.affected) || query.offset >= value.affected ||
      !validCount(value.unread) || value.unread > value.affected ||
      !Array.isArray(value.items) || value.items.length !== Math.min(PAGE_SIZE, value.affected - query.offset)) {
    return false;
  }
  const asOf = timestamp(value.asOf);
  if (!Number.isFinite(asOf)) return false;

  let previousId = "";
  let unread = 0;
  for (const item of value.items) {
    if (!exactRecord(item, DEVICE_FIELDS) ||
        typeof item.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) || item.id <= previousId ||
        typeof item.siteId !== "string" || groupScopeParams({ siteId: item.siteId, groupId: null }) === null ||
        !positiveInteger(item.generation) || !STATES.has(item.state) ||
        typeof item.acknowledged !== "boolean" || !(timestamp(item.lastFailureAt) <= asOf)) return false;
    previousId = item.id;
    if (!item.acknowledged) unread++;
  }
  return unread <= value.unread && value.items.length - unread <= value.affected - value.unread;
}

type SeenDevice = { id: string; acknowledged: boolean };
type SeenGroup = {
  affected: number;
  unread: number;
  seen: number;
  seenUnread: number;
  pages: Map<number, SeenDevice[]>;
};

export type RelayNoticeVisits = Map<string, SeenGroup>;

// The caller owns one history per summary and supplies individually validated pages.
export function recordRelayNoticePage(visits: RelayNoticeVisits, page: RelayNoticePage): boolean {
  const { pool, revision, affected, unread, offset, items } = page;
  const key = JSON.stringify([pool, revision]);
  const group: SeenGroup = visits.get(key) ?? {
    affected, unread, seen: 0, seenUnread: 0, pages: new Map(),
  };
  if (group.affected !== affected || group.unread !== unread || !items.length) return false;

  const previous = group.pages.get(offset);
  if (previous) {
    return previous.length === items.length && previous.every(({ id, acknowledged }, index) =>
      id === items[index].id && acknowledged === items[index].acknowledged);
  }

  const first = items[0].id;
  const last = items[items.length - 1].id;
  for (const [start, devices] of group.pages) {
    if (start < offset ? devices[devices.length - 1].id >= first : last >= devices[0].id) return false;
  }

  const seen = group.seen + items.length;
  const seenUnread = group.seenUnread + items.filter(item => !item.acknowledged).length;
  if (seenUnread > unread || unread - seenUnread > affected - seen) return false;

  group.pages.set(offset, items.map(({ id, acknowledged }) => ({ id, acknowledged })));
  group.seen = seen;
  group.seenUnread = seenUnread;
  visits.set(key, group);
  return true;
}

export function validRelayNoticeTransition(current: RelayNoticePage | null, incoming: RelayNoticePage): boolean {
  const visits: RelayNoticeVisits = new Map();
  return (!current || recordRelayNoticePage(visits, current)) && recordRelayNoticePage(visits, incoming);
}

export function validRelayNoticeAck(value: unknown, target: RelayNoticeTarget): value is RelayNoticeAck {
  return exactRecord(value, ACK_FIELDS) && validRelayNoticeScope(value.scopeRevision) &&
    value.pool === target.pool && value.revision === target.revision &&
    positiveInteger(value.affected) && value.acknowledged === true;
}
