export type SessionPowerScope = Readonly<{
  ownerId: string;
  sessionId: string;
  connectionEpoch: number;
  deviceId: string;
}>;

export type SessionPowerAccess = "allowed" | "excluded" | "denied" | "unsupported" | "revoked";
export type SessionPowerAvailability = SessionPowerAccess | "disconnected";

export type HostPowerReading = Readonly<{
  percent: number;
  state: "battery" | "charging" | "pluggedIn";
  observedAt?: number;
  expiresAt?: number;
}>;

const MAX_OBSERVATION_WINDOW_MS = 60_000;

export type SessionPowerContext = Readonly<{
  scope: SessionPowerScope;
  access: SessionPowerAccess;
  hostPower?: HostPowerReading;
}>;

export type SessionPowerAuthorityState = SessionPowerContext & Readonly<{
  hostPlatform: string;
  negotiatedSleepHold?: boolean;
}>;

export function authorizedPowerContext(
  state: SessionPowerAuthorityState | null,
  now: number = Date.now(),
): SessionPowerContext | null {
  if (!state || !state.scope) return null;
  const { ownerId, sessionId, deviceId, connectionEpoch } = state.scope;
  if (![ownerId, sessionId, deviceId].every(id => typeof id === "string" && id.trim())
    || !Number.isSafeInteger(connectionEpoch) || connectionEpoch < 0) return null;

  let access = state.access;
  if (state.hostPlatform !== "Windows" && state.hostPlatform !== "Macos") access = "unsupported";
  else if (access === "allowed" && state.negotiatedSleepHold !== true) access = "excluded";
  else if (access !== "allowed" && access !== "excluded" && access !== "denied"
    && access !== "unsupported" && access !== "revoked") access = "denied";
  return {
    scope: { ownerId, sessionId, deviceId, connectionEpoch },
    access,
    hostPower: access === "allowed" ? hostPowerReading(state.hostPower, now) : undefined,
  };
}

export function samePowerScope(a: SessionPowerScope, b: SessionPowerScope): boolean {
  return a.ownerId === b.ownerId && a.sessionId === b.sessionId
    && a.connectionEpoch === b.connectionEpoch && a.deviceId === b.deviceId;
}

export function hostPowerReading(
  reading?: HostPowerReading,
  now: number = Date.now(),
): HostPowerReading | undefined {
  if (!reading || !Number.isFinite(reading.percent) || reading.percent < 0 || reading.percent > 100) return;
  if (reading.state !== "battery" && reading.state !== "charging" && reading.state !== "pluggedIn") return;
  const { observedAt, expiresAt } = reading;
  if (observedAt === undefined && expiresAt === undefined) {
    return Object.freeze({ percent: Math.round(reading.percent), state: reading.state });
  }
  if (observedAt === undefined || expiresAt === undefined) return;
  if (!Number.isSafeInteger(observedAt) || !Number.isSafeInteger(expiresAt)) return;
  const at = Number.isFinite(now) ? now : Date.now();
  if (observedAt > at) return;
  if (expiresAt <= observedAt || expiresAt - observedAt > MAX_OBSERVATION_WINDOW_MS) return;
  if (expiresAt <= at) return;
  return Object.freeze({
    percent: Math.round(reading.percent),
    state: reading.state,
    observedAt,
    expiresAt,
  });
}
