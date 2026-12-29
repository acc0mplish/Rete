import type { RestoreDisabledReason } from "./session-visibility.ts";

export interface VisibilityAccessContext {
  readonly access?: string; readonly state?: string; readonly expiresAt?: number | null; readonly connectionEpoch?: number | null;
  readonly scope?: { readonly ownerId?: string; readonly sessionId?: string; readonly connectionEpoch?: number | null; readonly deviceId?: string } | null;
}

export type Access = {
  readonly ownerId: string | null;
  readonly deviceId: string | null;
  readonly state: string | null;
  readonly epoch: number | null;
  readonly sessionId: string | null;
  readonly expiresAt: number | null;
  readonly expiryInvalid: boolean;
};

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const stringOrNull = (value: unknown): string | null => typeof value === "string" ? value : null;

export function captureAccess(input?: VisibilityAccessContext | null): Access | null {
  if (!input) return null;
  const scope = input.scope ?? null;
  const epoch = isFiniteNumber(input.connectionEpoch) ? input.connectionEpoch
    : scope && isFiniteNumber(scope.connectionEpoch) ? scope.connectionEpoch : null;
  const raw = input.expiresAt;
  return {
    ownerId: stringOrNull(scope?.ownerId), deviceId: stringOrNull(scope?.deviceId),
    state: stringOrNull(input.access) ?? stringOrNull(input.state), epoch, sessionId: scope ? stringOrNull(scope.sessionId) : null,
    expiresAt: isFiniteNumber(raw) ? raw : null, expiryInvalid: raw !== undefined && raw !== null && !isFiniteNumber(raw),
  };
}

export const closedReasonCode = (kind: string): RestoreDisabledReason =>
  kind === "kicked" || kind === "codeChanged" || kind === "invalidCode" || kind === "codeNotFound" ? "revoked"
    : kind === "hostKeyChanged" ? "replaced" : "ended";

export function accessProblem(snapshot: Access | null, current: Access | null, now: number): RestoreDisabledReason | null {
  for (const active of [snapshot, current]) {
    if (!active) continue;
    if (active.state === "revoked" || active.state === "denied" || active.state === "excluded") return "revoked";
    if (active.state === "expired") return "expired";
    if (active.state === "disconnected") return "notLive";
    if (active.expiryInvalid || (active.expiresAt !== null && active.expiresAt <= now)) return "expired";
    if (active.state !== "allowed" && active.state !== "unsupported") return "access";
  }
  if (!current || !snapshot) return null;
  if (snapshot.state !== current.state || snapshot.ownerId !== current.ownerId) return "access";
  if (snapshot.sessionId !== current.sessionId || snapshot.deviceId !== current.deviceId) return "replaced";
  if ((snapshot.epoch !== null || current.epoch !== null) &&
    (snapshot.epoch === null || current.epoch === null || snapshot.epoch !== current.epoch)) return "generation";
  return null;
}
