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
}>;

export type SessionPowerContext = Readonly<{
  scope: SessionPowerScope;
  access: SessionPowerAccess;
  hostPower?: HostPowerReading;
}>;

export function samePowerScope(a: SessionPowerScope, b: SessionPowerScope): boolean {
  return a.ownerId === b.ownerId && a.sessionId === b.sessionId
    && a.connectionEpoch === b.connectionEpoch && a.deviceId === b.deviceId;
}

export function hostPowerReading(reading?: HostPowerReading): HostPowerReading | undefined {
  if (!reading || !Number.isFinite(reading.percent) || reading.percent < 0 || reading.percent > 100) return;
  if (reading.state !== "battery" && reading.state !== "charging" && reading.state !== "pluggedIn") return;
  return Object.freeze({ percent: Math.round(reading.percent), state: reading.state });
}
