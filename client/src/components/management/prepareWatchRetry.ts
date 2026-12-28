import { buildWatchRetry } from "./buildWatchRetry.ts";
import type { BatchRetryRequest, BatchWatchPage, DeviceId } from "./contracts.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type RetryPlan = { readonly parentId: string; readonly body: BatchRetryRequest };

export function prepareWatchRetry(
  before: BatchWatchPage, page: BatchWatchPage, ids: readonly DeviceId[], operationId: string,
): RetryPlan | null {
  if (!UUID_V4.test(operationId) || operationId === before.operationId) return null;
  const body = buildWatchRetry(before, page, ids, operationId);
  return body === null ? null : { parentId: before.operationId, body };
}

export function retryNoticeKind(
  status: 400 | 404 | 409 | 503 | null, unconfirmed: boolean,
): "unknown" | "rejected" | "started" {
  if (unconfirmed || status === 503) return "unknown";
  return status === null ? "started" : "rejected";
}

export function matchesRetryResult(plan: RetryPlan, page: BatchWatchPage): boolean {
  const { operationId, targets } = plan.body;
  if (page.operationId !== operationId || page.items.length !== targets.length) return false;

  const watchIds = new Set(targets.map((target) => target.watchId));
  for (const [index, item] of page.items.entries()) {
    const target = targets[index];
    const { watchId } = item;
    if (item.id !== target.id || item.generation !== target.generation ||
        item.state === "suspended" || item.state === "busy" ||
        watchId === null || !UUID_V4.test(watchId) || watchIds.has(watchId)) return false;
    watchIds.add(watchId);
  }
  return true;
}
