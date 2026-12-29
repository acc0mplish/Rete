import { TRUST_ROLLOUT_STATUSES } from "../src/components/management/trustRolloutTypes.ts";
import type { TrustRolloutPage, TrustRolloutRow, TrustRolloutStatus } from "../src/components/management/trustRolloutTypes.ts";
import { exactRecord, positiveInteger, timestamp } from "./batchValidation.ts";
import { validCount } from "./groupHealth.ts";

const PAGE_FIELDS = ["scopeRevision", "asOf", "revision", "counts", "total", "offset", "items"];
const STATUS_PAGE_FIELDS = [...PAGE_FIELDS, "status", "matched"];
const DEVICE_PAGE_FIELDS = [...PAGE_FIELDS, "device", "matched"];
const ROW_FIELDS = ["id", "site", "generation", "status", "receivedAt"];
const STATUSES: ReadonlySet<unknown> = new Set(TRUST_ROLLOUT_STATUSES);
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_SIZE = 20;
const STALE_AFTER_MS = 180_000;

export function validTrustRolloutOffset(value: unknown): value is number {
  return validCount(value) && value % PAGE_SIZE === 0;
}

export function validTrustRolloutScope(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.trim() === value;
}

export function validTrustRolloutStatus(value: unknown): value is TrustRolloutStatus {
  return STATUSES.has(value);
}

export function validTrustRolloutDevice(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID.test(value);
}

function validRow(value: unknown, asOf: number): value is TrustRolloutRow {
  if (!exactRecord(value, ROW_FIELDS) ||
      !validTrustRolloutDevice(value.id) ||
      typeof value.site !== "string" || value.site.length === 0 ||
      !positiveInteger(value.generation) || !validTrustRolloutStatus(value.status)) return false;

  const { status, receivedAt } = value;
  if (status === "unreported" || status === "suspended" || status === "outage") {
    return receivedAt === null;
  }
  const age = asOf - timestamp(receivedAt);
  return age >= 0 && (status === "stale" ? age > STALE_AFTER_MS : age <= STALE_AFTER_MS);
}

export function validTrustRolloutPage(
  value: unknown, offset: number, status?: TrustRolloutStatus, device?: string,
): value is TrustRolloutPage {
  if (device !== undefined && (!validTrustRolloutDevice(device) || status !== undefined || offset !== 0)) return false;
  const fields = device !== undefined ? DEVICE_PAGE_FIELDS : status !== undefined ? STATUS_PAGE_FIELDS : PAGE_FIELDS;
  if (!exactRecord(value, fields) || !validTrustRolloutScope(value.scopeRevision)) return false;
  const { asOf, revision, counts, total, items } = value;
  const time = timestamp(asOf);
  if (!Number.isFinite(time) || !validCount(total) || value.offset !== offset ||
      (revision === null ? total !== 0 : !positiveInteger(revision)) ||
      !exactRecord(counts, TRUST_ROLLOUT_STATUSES) || !Array.isArray(items)) return false;

  const pageTotal = status === undefined && device === undefined ? total : value.matched;
  if (!validCount(pageTotal) || (status !== undefined && (value.status !== status || pageTotal !== counts[status])) ||
      (device !== undefined && (value.device !== device || pageTotal > 1 || pageTotal > total)) ||
      (pageTotal === 0 ? offset !== 0 : offset >= pageTotal) ||
      items.length !== Math.min(PAGE_SIZE, pageTotal - offset)) return false;

  const remaining = new Map<TrustRolloutStatus, number>();
  let sum = 0;
  for (const status of TRUST_ROLLOUT_STATUSES) {
    const count = counts[status];
    if (!validCount(count)) return false;
    sum += count;
    remaining.set(status, count);
  }
  if (sum !== total) return false;

  let previousId = "";
  for (const item of items) {
    if (!validRow(item, time) || item.id <= previousId ||
        (status !== undefined && item.status !== status) || (device !== undefined && item.id !== device)) return false;
    const available = remaining.get(item.status);
    if (!available) return false;
    remaining.set(item.status, available - 1);
    previousId = item.id;
  }
  return true;
}
