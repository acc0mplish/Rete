import {
  PeripheralOccupancy,
  isPeripheralKind, leaseSnapshot, expirySnapshot,
  type OccupancyLease,
  type PeripheralKind,
} from "./peripheral-occupancy.ts";

export type PeripheralDriver = "ready" | "missing";
export type PeripheralPolicy = "allow" | "deny";
export type PeripheralConsentState = "pending" | "approved" | "rejected" | "revoked";
export type PeripheralBlockReason = "unknown-device" | "invalid-request" | "driver-missing" |
  "policy-blocked" | "consent-required" | "rejected" | "revoked" | "in-use" | "released";

export interface SyntheticPeripheralDevice {
  readonly id: string;
  readonly kind: PeripheralKind;
  readonly synthetic: true;
  readonly driver: PeripheralDriver;
  readonly policy: PeripheralPolicy;
}

export interface PeripheralSnapshot {
  readonly id: string;
  readonly kind: PeripheralKind;
  readonly synthetic: true;
  readonly driver: PeripheralDriver;
  readonly policy: PeripheralPolicy;
  readonly consent: PeripheralConsentState;
  readonly occupancy: "free" | "self" | "other";
  readonly blocked?: PeripheralBlockReason;
}

export type PeripheralMediaResult =
  | { readonly allowed: true; readonly lease: OccupancyLease }
  | { readonly allowed: false; readonly reason: PeripheralBlockReason };

type Entry = { readonly device: SyntheticPeripheralDevice; consent: PeripheralConsentState; lease?: OccupancyLease };

function validText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}

function validDevice(device: unknown): device is SyntheticPeripheralDevice {
  if (typeof device !== "object" || device === null) return false;
  const candidate = device as Record<string, unknown>;
  return candidate.synthetic === true && validText(candidate.id) &&
    isPeripheralKind(candidate.kind) &&
    (candidate.driver === "ready" || candidate.driver === "missing") &&
    (candidate.policy === "allow" || candidate.policy === "deny");
}

export class PeripheralConsent {
  readonly occupancy: PeripheralOccupancy;
  private readonly entries = new Map<string, Entry>();

  constructor(occupancy: PeripheralOccupancy = new PeripheralOccupancy()) {
    this.occupancy = occupancy;
  }

  register(device: SyntheticPeripheralDevice): boolean {
    if (!device || typeof device !== "object") return false;
    const { id, kind, synthetic, driver, policy } = device;
    const frozen = Object.freeze({ id, kind, synthetic, driver, policy });
    if (!validDevice(frozen) || this.entries.has(id)) return false;
    this.entries.set(frozen.id, { device: frozen, consent: "pending" });
    return true;
  }

  remove(deviceId: string): boolean {
    const entry = this.entries.get(deviceId);
    if (!entry) return false;
    this.entries.delete(deviceId);
    if (entry.lease) this.occupancy.release(entry.lease);
    return true;
  }
  consent(deviceId: string): PeripheralConsentState | undefined {
    return this.entries.get(deviceId)?.consent;
  }
  kind(deviceId: string): PeripheralKind | undefined {
    return this.entries.get(deviceId)?.device.kind;
  }
  approve(deviceId: string): boolean {
    const entry = this.entries.get(deviceId);
    if (!entry || entry.consent === "approved") return false;
    this.entries.set(deviceId, { device: entry.device, consent: "approved" });
    return true;
  }

  reject(deviceId: string): boolean {
    const entry = this.entries.get(deviceId);
    if (!entry || entry.consent !== "pending") return false;
    entry.consent = "rejected";
    return true;
  }

  revoke(deviceId: string): boolean {
    const entry = this.entries.get(deviceId);
    if (!entry || entry.consent !== "approved") return false;
    entry.consent = "revoked";
    const lease = entry.lease;
    delete entry.lease;
    if (lease) this.occupancy.release(lease);
    return true;
  }

  private status(deviceId: string, ownerId: string): PeripheralSnapshot["occupancy"] {
    const live = this.occupancy.holder(deviceId);
    if (!live) return "free";
    return live.ownerId === ownerId && live.token === this.entries.get(deviceId)?.lease?.token ? "self" : "other";
  }

  blockReason(deviceId: string, ownerId: string): PeripheralBlockReason | undefined {
    const entry = this.entries.get(deviceId);
    if (!entry) return "unknown-device";
    if (!validText(ownerId)) return "invalid-request";
    const { device } = entry;
    if (device.driver === "missing") return "driver-missing";
    if (device.policy === "deny") return "policy-blocked";
    if (entry.consent === "pending") return "consent-required";
    if (entry.consent === "rejected") return "rejected";
    if (entry.consent === "revoked") return "revoked";
    if (this.status(deviceId, ownerId) === "other") return "in-use";
    return undefined;
  }

  acquire(
    deviceId: string, ownerId: string, options: { expiresAt?: number } = {},
  ): PeripheralMediaResult {
    const grant = this.entries.get(deviceId);
    const expiry = expirySnapshot(options);
    const blocked = this.blockReason(deviceId, ownerId);
    if (blocked) return { allowed: false, reason: blocked };
    if (!grant) return { allowed: false, reason: "unknown-device" };
    const stillApproved = () => grant === this.entries.get(deviceId) && grant.consent === "approved";
    if (!stillApproved()) return { allowed: false, reason: "revoked" };
    const result = this.occupancy.acquire(deviceId, ownerId, expiry, stillApproved);
    if (!stillApproved()) return { allowed: false, reason: "revoked" };
    if (!result.ok) return { allowed: false, reason: result.reason === "in-use" ? "in-use" : "invalid-request" };
    grant.lease = result.lease;
    return { allowed: true, lease: result.lease };
  }

  gate(lease: OccupancyLease): PeripheralMediaResult {
    const ids = leaseSnapshot(lease);
    if (!ids) return { allowed: false, reason: "invalid-request" };
    const blocked = this.blockReason(ids.deviceId, ids.ownerId);
    if (blocked) return { allowed: false, reason: blocked };
    const owned = this.entries.get(ids.deviceId)?.lease;
    if (!owned || owned.token !== ids.token || owned.ownerId !== ids.ownerId ||
        !this.occupancy.holds(owned)) return { allowed: false, reason: "released" };
    return { allowed: true, lease: owned };
  }

  replace(lease: OccupancyLease, options: { expiresAt?: number } = {}): PeripheralMediaResult {
    const expiry = expirySnapshot(options);
    const checked = this.gate(lease);
    if (!checked.allowed) return checked;
    const result = this.occupancy.replace(checked.lease, expiry);
    if (!result.ok) {
      const reason = result.reason === "in-use" ? "in-use"
        : result.reason === "stale" ? "released" : "invalid-request";
      return { allowed: false, reason };
    }
    this.entries.get(checked.lease.deviceId)!.lease = result.lease;
    return { allowed: true, lease: result.lease };
  }

  release(deviceId: string, ownerId: string): boolean {
    const entry = this.entries.get(deviceId);
    if (!entry?.lease || entry.lease.ownerId !== ownerId) return false;
    return this.releaseLease(entry.lease);
  }
  releaseLease(lease: OccupancyLease): boolean {
    const entry = this.entries.get(lease.deviceId);
    if (!entry || entry.lease !== lease) return false;
    delete entry.lease;
    return this.occupancy.release(lease);
  }

  releaseOwner(ownerId: string): number {
    let count = 0;
    for (const id of this.entries.keys()) if (this.release(id, ownerId)) count++;
    return count;
  }

  expire(): number {
    let count = 0;
    for (const { lease } of this.entries.values()) if (lease) count += this.occupancy.expire(lease);
    return count;
  }

  snapshot(ownerId: string): PeripheralSnapshot[] {
    const snapshots: PeripheralSnapshot[] = [];
    for (const { device, consent } of this.entries.values()) {
      const occupancy = validText(ownerId)
        ? this.status(device.id, ownerId) : "free";
      const blocked = this.blockReason(device.id, ownerId);
      snapshots.push({
        id: device.id, kind: device.kind, synthetic: true as const,
        driver: device.driver, policy: device.policy,
        consent, occupancy, ...(blocked ? { blocked } : {}),
      });
    }
    return snapshots;
  }
}
