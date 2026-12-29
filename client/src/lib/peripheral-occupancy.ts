export type PeripheralKind = "microphone" | "camera" | "peripheral";

export function isPeripheralKind(value: unknown): value is PeripheralKind {
  return value === "microphone" || value === "camera" || value === "peripheral";
}

export interface OccupancyLease {
  readonly deviceId: string;
  readonly ownerId: string;
  readonly token: symbol;
  readonly expiresAt?: number;
}

export type OccupancyAcquireResult =
  | { readonly ok: true; readonly lease: OccupancyLease }
  | { readonly ok: false; readonly reason: "invalid" | "in-use" };

export type OccupancyReplaceResult =
  | { readonly ok: true; readonly lease: OccupancyLease }
  | { readonly ok: false; readonly reason: "invalid" | "stale" | "in-use" };

function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}

export function leaseSnapshot(value: unknown): OccupancyLease | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { deviceId, ownerId, token } = value as Partial<OccupancyLease>;
  if (!validId(deviceId) || !validId(ownerId) || typeof token !== "symbol") return undefined;
  return { deviceId, ownerId, token };
}

export function expirySnapshot(options: { expiresAt?: number }): { expiresAt?: number } {
  const expiresAt = options?.expiresAt;
  return expiresAt === undefined ? {} : { expiresAt };
}

function validExpiry(expiresAt: unknown, now: number): expiresAt is number | undefined {
  return expiresAt === undefined ||
    (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now);
}

export class PeripheralOccupancy {
  private readonly leases = new Map<string, OccupancyLease>();
  private readonly detachListeners = new Map<symbol, () => void>();
  private readonly clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  onDetach(lease: OccupancyLease, listener: () => void): boolean {
    if (this.leases.get(lease.deviceId) !== lease || this.detachListeners.has(lease.token)) return false;
    this.detachListeners.set(lease.token, listener);
    return true;
  }

  private detach(lease: OccupancyLease): void {
    this.leases.delete(lease.deviceId);
    this.notifyDetach(lease);
  }

  private notifyDetach(lease: OccupancyLease): void {
    const listener = this.detachListeners.get(lease.token);
    this.detachListeners.delete(lease.token);
    // Finish the occupancy and consent updates before notifying the channel.
    if (listener) queueMicrotask(listener);
  }

  private current(deviceId: string, now = this.clock()): OccupancyLease | undefined {
    const lease = this.leases.get(deviceId);
    if (!lease) return undefined;
    if (lease.expiresAt !== undefined && lease.expiresAt <= now) {
      this.detach(lease);
      return undefined;
    }
    return lease;
  }

  private create(deviceId: string, ownerId: string, expiresAt?: number): OccupancyLease {
    const lease: OccupancyLease = expiresAt === undefined
      ? { deviceId, ownerId, token: Symbol(deviceId) }
      : { deviceId, ownerId, token: Symbol(deviceId), expiresAt };
    return Object.freeze(lease);
  }

  acquire(
    deviceId: string,
    ownerId: string,
    options: { expiresAt?: number } = {},
    stillApproved: () => boolean = () => true,
  ): OccupancyAcquireResult {
    const { expiresAt } = expirySnapshot(options);
    const now = this.clock();
    if (!validId(deviceId) || !validId(ownerId) || !validExpiry(expiresAt, now)) {
      return { ok: false, reason: "invalid" };
    }
    if (!stillApproved()) return { ok: false, reason: "invalid" };
    if (this.current(deviceId, now)) return { ok: false, reason: "in-use" };
    const lease = this.create(deviceId, ownerId, expiresAt);
    this.leases.set(deviceId, lease);
    return { ok: true, lease };
  }

  replace(input: OccupancyLease, options: { expiresAt?: number } = {}): OccupancyReplaceResult {
    const lease = leaseSnapshot(input);
    const { expiresAt } = expirySnapshot(options);
    const now = this.clock();
    if (!lease || !validExpiry(expiresAt, now)) {
      return { ok: false, reason: "invalid" };
    }
    const current = this.current(lease.deviceId, now);
    if (!current) return { ok: false, reason: "stale" };
    if (current.ownerId !== lease.ownerId) return { ok: false, reason: "in-use" };
    if (current.token !== lease.token) return { ok: false, reason: "stale" };
    const next = this.create(lease.deviceId, lease.ownerId, expiresAt);
    this.leases.set(lease.deviceId, next);
    this.notifyDetach(current);
    return { ok: true, lease: next };
  }

  release(input: OccupancyLease): boolean {
    const lease = leaseSnapshot(input);
    if (!lease) return false;
    const current = this.current(lease.deviceId);
    if (!current || current.ownerId !== lease.ownerId || current.token !== lease.token) {
      return false;
    }
    this.detach(current);
    return true;
  }

  releaseOwner(ownerId: string): number {
    if (!validId(ownerId)) return 0;
    let released = 0;
    for (const lease of this.leases.values()) {
      if (lease.ownerId !== ownerId) continue;
      this.detach(lease);
      released++;
    }
    return released;
  }

  expire(input?: OccupancyLease): number {
    const now = this.clock();
    if (input !== undefined) {
      const lease = leaseSnapshot(input);
      if (!lease) return 0;
      const current = this.leases.get(lease.deviceId);
      if (!current || current.ownerId !== lease.ownerId || current.token !== lease.token ||
          current.expiresAt === undefined || current.expiresAt > now) {
        return 0;
      }
      this.detach(current);
      return 1;
    }
    let released = 0;
    for (const current of this.leases.values()) {
      if (current.expiresAt === undefined || current.expiresAt > now) continue;
      this.detach(current);
      released++;
    }
    return released;
  }

  holder(deviceId: string): OccupancyLease | undefined {
    return validId(deviceId) ? this.current(deviceId) : undefined;
  }

  occupancy(deviceId: string, ownerId: string): "free" | "self" | "other" {
    const current = this.holder(deviceId);
    if (!current) return "free";
    return current.ownerId === ownerId ? "self" : "other";
  }

  holds(input: OccupancyLease): boolean {
    const lease = leaseSnapshot(input);
    if (!lease) return false;
    const current = this.current(lease.deviceId);
    return !!current && current.ownerId === lease.ownerId && current.token === lease.token;
  }
}
