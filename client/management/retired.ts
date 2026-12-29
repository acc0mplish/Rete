import type { EnrollmentEvent, RetiredPage, RetiredQuery } from "../src/components/management/contracts.ts";

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;
const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 3_600_000;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_KINDS = new Set<EnrollmentEvent["kind"]>([
  "registered", "moved", "replaced", "retired", "reactivated", "baseline",
]);

type RetiredDates = Pick<RetiredQuery, "retiredFrom" | "retiredTo">;

function dateStart(value: string): number {
  if (typeof value !== "string" || value.length !== 10 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return NaN;
  const timestamp = value + "T00:00:00.000Z";
  const time = Date.parse(timestamp);
  return Number.isFinite(time) && new Date(time).toISOString() === timestamp
    ? time - KST_OFFSET_MS : NaN;
}

function retiredBounds({ retiredFrom, retiredTo }: RetiredDates): [number, number] {
  return [
    retiredFrom === undefined ? -Infinity : dateStart(retiredFrom),
    retiredTo === undefined ? Infinity : dateStart(retiredTo) + DAY_MS,
  ];
}

export function validRetiredDates(query: RetiredDates): boolean {
  const [start, end] = retiredBounds(query);
  return start < end;
}

export function retiredPath({
  q, site, cursor, retiredFrom, retiredTo, generation, recovery, recoveryState,
}: RetiredQuery): string {
  const params = new URLSearchParams();
  if (q !== "") params.set("q", q);
  if (site !== null) params.set("site", site);
  if (cursor !== null) params.set("cursor", cursor);
  if (retiredFrom !== undefined) params.set("retiredFrom", retiredFrom);
  if (retiredTo !== undefined) params.set("retiredTo", retiredTo);
  if (validGeneration(generation)) params.set("generation", String(generation));
  if (recovery === true) {
    params.set("recovery", "1");
    if (recoveryState !== undefined) params.set("recoveryState", recoveryState);
  }
  return params.size ? "/retired?" + params : "/retired";
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) &&
    new Date(time).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z"));
}

export function validGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validRecoveryState(value: unknown): boolean {
  return value === "pending" || value === "confirmed" || value === "unknown";
}

export function validRetiredRecovery({ recovery, recoveryState }: RetiredQuery): boolean {
  if (recovery === true) return recoveryState === undefined || validRecoveryState(recoveryState);
  return recovery === undefined && recoveryState === undefined;
}

export function validRetiredPage(data: RetiredPage, query: RetiredQuery): boolean {
  const [start, end] = retiredBounds(query);
  const { generation, recovery, recoveryState } = query;
  const hasGeneration = generation !== undefined;
  const includeRecovery = recovery === true;
  const hasRecoveryState = recoveryState !== undefined;
  const pageKeyCount = 4 + Number(hasGeneration) + Number(includeRecovery) + Number(hasRecoveryState);
  if (!(start < end) || !validRetiredRecovery(query)) return false;
  if (!nonempty(data?.scopeRevision) || Object.keys(data).length !== pageKeyCount ||
      Object.prototype.hasOwnProperty.call(data, "generation") !== hasGeneration ||
      data.generation !== generation || (hasGeneration && !validGeneration(generation)) ||
      Object.hasOwn(data, "recovery") !== includeRecovery || data.recovery !== recovery ||
      Object.hasOwn(data, "recoveryState") !== hasRecoveryState || data.recoveryState !== recoveryState ||
      !Number.isSafeInteger(data.total) || !Array.isArray(data.items) ||
      data.items.length > PAGE_SIZE || data.items.length > data.total) return false;

  const count = data.items.length;
  if (query.cursor === null && count !== Math.min(data.total, PAGE_SIZE)) return false;
  if (query.cursor !== null && data.total <= PAGE_SIZE) return false;
  if (data.nextCursor === null) {
    if (query.cursor === null && data.total > count) return false;
    if (query.cursor !== null && count !== (data.total % PAGE_SIZE || PAGE_SIZE)) return false;
  } else if (!nonempty(data.nextCursor) || data.nextCursor.length > MAX_CURSOR_LENGTH ||
      data.nextCursor === query.cursor || count !== PAGE_SIZE ||
      data.total <= (query.cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE)) {
    return false;
  }

  const ids = new Set<string>();
  const q = query.q.toLowerCase();
  const rowKeyCount = includeRecovery ? 6 : 5;
  for (const row of data.items) {
    if (typeof row?.id !== "string" || !DEVICE_ID.test(row.id) || ids.has(row.id) ||
        Object.keys(row).length !== rowKeyCount || !row.id.toLowerCase().includes(q) ||
        Object.hasOwn(row, "recoveryAtRetirement") !== includeRecovery ||
        !validGeneration(row.generation) || (hasGeneration && row.generation !== generation) ||
        !nonempty(row.siteId) ||
        (query.site !== null && row.siteId !== query.site) || !validTimestamp(row.retiredAt) ||
        !Array.isArray(row.events) || row.events.length < 1 || row.events.length > PAGE_SIZE) return false;

    const rowState = row.recoveryAtRetirement;
    if (includeRecovery ? !validRecoveryState(rowState) : rowState !== undefined) return false;
    if (hasRecoveryState && rowState !== recoveryState) return false;

    const retiredTime = Date.parse(row.retiredAt);
    if (retiredTime < start || retiredTime >= end) return false;

    const first = row.events[0];
    if (first?.kind !== "retired" || first.generation !== row.generation ||
        first.siteId !== row.siteId || first.recordedAt !== row.retiredAt) return false;
    for (const event of row.events) {
      if (!event || Object.keys(event).length !== 4 || !EVENT_KINDS.has(event.kind) ||
          !validGeneration(event.generation) || event.generation > row.generation ||
          !nonempty(event.siteId) || !validTimestamp(event.recordedAt)) return false;
    }
    ids.add(row.id);
  }
  return true;
}
