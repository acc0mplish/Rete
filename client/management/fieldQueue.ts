import type { FieldQueuePage, FieldQueueQuery } from "../src/components/management/contracts.ts";

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STATES = ["none", "pending", "confirmed"] as const;

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function validFieldQueueCursor(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_CURSOR_LENGTH &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value);
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function fieldQueuePath({ q, site, state, cursor }: FieldQueueQuery): string | null {
  if (typeof q !== "string" || (q !== "" && !DEVICE_ID.test(q)) ||
      (site !== null && (typeof site !== "string" || site === "")) ||
      (state !== "all" && !STATES.some(value => value === state))) return null;

  const params = new URLSearchParams({ state });
  if (q !== "") params.set("q", q);
  if (site !== null) params.set("site", site);
  if (cursor !== null) params.set("cursor", cursor);
  return "/field-recovery-queue?" + params;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validPagination(total: number, length: number, cursor: string | null, next: unknown): boolean {
  if (cursor === null) {
    if (length !== Math.min(total, PAGE_SIZE)) return false;
    if (total <= PAGE_SIZE) return next === null;
  } else {
    if (total <= PAGE_SIZE) return false;
    if (next === null) return length === (total % PAGE_SIZE || PAGE_SIZE);
    if (total <= 2 * PAGE_SIZE) return false;
  }
  return length === PAGE_SIZE && validFieldQueueCursor(next) && next !== cursor;
}

export function validFieldQueuePage(data: unknown, query: FieldQueueQuery): data is FieldQueuePage {
  if (!exactKeys(data, ["scopeRevision", "total", "counts", "items", "nextCursor"]) ||
      !nonempty(data.scopeRevision) || data.scopeRevision.trim() !== data.scopeRevision ||
      !validCount(data.total) || !Array.isArray(data.items)) return false;

  const { counts, total, items } = data;
  if (!exactKeys(counts, STATES)) return false;
  const { none, pending, confirmed } = counts;
  if (!validCount(none) || !validCount(pending) || !validCount(confirmed)) return false;
  const stateCounts = { none, pending, confirmed };
  const all = none + pending + confirmed;
  if (!Number.isSafeInteger(all) || total !== (query.state === "all" ? all : stateCounts[query.state]) ||
      !validPagination(total, items.length, query.cursor, data.nextCursor)) return false;

  const pageCounts = { none: 0, pending: 0, confirmed: 0 };
  const q = query.q.toLowerCase();
  let previousId = "";
  for (const item of items) {
    if (!exactKeys(item, ["id", "name", "siteId", "generation", "state", "changedAt"]) ||
        typeof item.id !== "string" || !DEVICE_ID.test(item.id) || item.id <= previousId ||
        !item.id.toLowerCase().includes(q) || !nonempty(item.name) || !nonempty(item.siteId) ||
        (query.site !== null && item.siteId !== query.site) ||
        !validCount(item.generation) || item.generation === 0) return false;

    const state = STATES.find(value => value === item.state);
    if (state === undefined || (query.state !== "all" && state !== query.state) ||
        (state === "none" ? item.changedAt !== null : !validTimestamp(item.changedAt))) return false;

    pageCounts[state] += 1;
    if (pageCounts[state] > stateCounts[state]) return false;
    previousId = item.id;
  }
  return true;
}
