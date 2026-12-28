import { exactRecord, timestamp, validItem } from "../../../management/batchValidation.ts";
import { validAttempts } from "../../../management/reportWatch.ts";
import type { BatchWatchItem, BatchWatchPage, DeviceId, ReportWatchAttempt } from "./contracts.ts";

const ATTEMPT_ENTRY_FIELDS = ["id", "watchId", "attempts"];

export type AttemptKind = "excluded" | "none" | ReportWatchAttempt["state"];

export function attemptKind(watchId: string | null, attempts: readonly ReportWatchAttempt[]): AttemptKind {
  return watchId === null ? "excluded" : attempts.at(-1)?.state ?? "none";
}

export function attemptEvidence(page: BatchWatchPage): ReadonlyMap<DeviceId, AttemptKind> | null {
  const { items, attempts, startedAt, asOf } = page;
  if (page.links !== undefined || page.followUp !== undefined ||
      page.builds !== undefined || page.versions !== undefined ||
      !Array.isArray(items) || items.length < 1 || items.length > 100 ||
      !Array.isArray(attempts) || attempts.length !== items.length) return null;

  const started = timestamp(startedAt);
  if (!Number.isFinite(started) || !Number.isFinite(timestamp(asOf))) return null;
  const expiresAt = new Date(started + 900_000).toISOString();
  const evidence = new Map<DeviceId, AttemptKind>();
  const watchIds = new Set<string>();

  for (const [index, item] of page.items.entries()) {
    if (!validItem(item, started) || evidence.has(item.id)) return null;
    const { id, watchId, state, finishedAt, sequence } = item;
    if (watchId !== null) {
      if (watchIds.has(watchId)) return null;
      watchIds.add(watchId);
    }

    const entry = page.attempts?.[index];
    if (!exactRecord(entry, ATTEMPT_ENTRY_FIELDS) || entry.id !== id || entry.watchId !== watchId) return null;
    const watch = state === "busy" || state === "suspended" ? null : {
      state, startedAt, expiresAt, finishedAt, sequence,
    };
    if (!validAttempts(entry.attempts, asOf, watch)) return null;
    evidence.set(id, attemptKind(watchId, entry.attempts));
  }
  return evidence;
}

export function attemptGenerations(items: readonly BatchWatchItem[]): number[] {
  return [...new Set(items.map(item => item.generation))].sort((left, right) => left - right);
}
