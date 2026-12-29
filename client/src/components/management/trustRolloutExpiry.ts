import { timestamp } from "../../../management/batchValidation.ts";
import type { TrustRolloutPage } from "./trustRolloutTypes.ts";

const STALE_AFTER_MS = 180_000;

export function rolloutLifetimeMs(page: TrustRolloutPage): number {
  const asOf = timestamp(page.asOf);
  if (!Number.isFinite(asOf)) return 0;

  let lifetime = STALE_AFTER_MS;
  for (const { status, receivedAt } of page.items) {
    if (status !== "target" && status !== "previous" && status !== "unexpected") continue;

    const received = timestamp(receivedAt);
    if (!Number.isFinite(received) || received > asOf) return 0;

    // The server marks a row stale only once its age exceeds 180 seconds.
    lifetime = Math.min(lifetime, received + STALE_AFTER_MS + 1 - asOf);
  }
  return Math.max(0, lifetime);
}
