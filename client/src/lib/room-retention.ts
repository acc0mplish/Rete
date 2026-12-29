export type SyntheticRetentionApproval = Readonly<{
  syntheticOnly: true;
  separatelyApproved: true;
  ttlMs: number;
}>;

export const MAX_ROOM_RETENTION_MS = 60_000;

function approvedTtl(approval?: SyntheticRetentionApproval): number {
  if (!approval || typeof approval !== "object") return 0;
  try {
    const value = (key: keyof SyntheticRetentionApproval): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(approval, key);
      return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    };
    if (value("syntheticOnly") !== true || value("separatelyApproved") !== true) return 0;
    const ttl = value("ttlMs");
    return typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl > 0 &&
      ttl <= MAX_ROOM_RETENTION_MS ? ttl : 0;
  } catch {
    return 0;
  }
}

// A room-local vault driven by the fixture's synthetic clock, initially zero.
export function createRoomRetention<T>(approval?: SyntheticRetentionApproval) {
  const ttl = approvedTtl(approval);

  let now = 0;
  let finalized = false;
  let archive: Readonly<{ expiresAt: number; value: T }> | undefined;

  return Object.freeze({
    finalize(value: T) {
      if (finalized) return;
      finalized = true;
      if (ttl > 0 && Number.isSafeInteger(now + ttl)) {
        archive = Object.freeze({ expiresAt: now + ttl, value });
      }
    },
    discard() {
      finalized = true;
      archive = undefined;
    },
    advanceTo(next: number) {
      if (!Number.isSafeInteger(next) || next < now) return false;
      now = next;
      if (archive && now >= archive.expiresAt) archive = undefined;
      return true;
    },
    read: () => archive,
  });
}
