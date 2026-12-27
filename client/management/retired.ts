import type { EnrollmentEvent, RetiredPage, RetiredQuery } from "../src/components/management/contracts.ts";

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_KINDS = new Set<EnrollmentEvent["kind"]>([
  "registered", "moved", "replaced", "retired", "reactivated", "baseline",
]);

export function retiredPath({ q, site, cursor }: RetiredQuery): string {
  const params = new URLSearchParams();
  if (q !== "") params.set("q", q);
  if (site !== null) params.set("site", site);
  if (cursor !== null) params.set("cursor", cursor);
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

function validGeneration(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

export function validRetiredPage(data: RetiredPage, query: RetiredQuery): boolean {
  if (!nonempty(data?.scopeRevision) || Object.keys(data).length !== 4 ||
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
  for (const row of data.items) {
    if (typeof row?.id !== "string" || !DEVICE_ID.test(row.id) || ids.has(row.id) ||
        Object.keys(row).length !== 5 || !row.id.toLowerCase().includes(q) ||
        !validGeneration(row.generation) || !nonempty(row.siteId) ||
        (query.site !== null && row.siteId !== query.site) || !validTimestamp(row.retiredAt) ||
        !Array.isArray(row.events) || row.events.length < 1 || row.events.length > PAGE_SIZE) return false;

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
