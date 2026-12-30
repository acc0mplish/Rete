export const SESSION_QUALITY_FRESH_MS = 15_000;

const codecs = ["av1", "h265", "h264", "av1High", "riv"] as const;

export type SessionQualityReading = Readonly<{
  observedAt: number;
  rttMs: number;
  lossPermille: number;
  codec: typeof codecs[number];
}>;

// The trusted caller supplies the same principal object for a login's lifetime.
export type SessionQualityPrincipal = Readonly<{ operatorId: string }>;

export type SessionQualityAuthority = Readonly<{
  principal: SessionQualityPrincipal;
  assignmentId: string;
  sessionId: string;
  expiresAt: number;
}>;

export type SessionQualityReader = (
  principal: SessionQualityPrincipal, assignmentId: string,
) => unknown;

export function isCurrentQualityAuthority(authority: SessionQualityAuthority, now: number) {
  return Boolean(authority.principal.operatorId && authority.assignmentId && authority.sessionId) &&
    Number.isSafeInteger(now) && Number.isSafeInteger(authority.expiresAt) && now < authority.expiresAt;
}

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isCodec(value: unknown): value is SessionQualityReading["codec"] {
  return codecs.some(codec => value === codec);
}

export function readFreshQuality(value: unknown, now: number): SessionQualityReading | null {
  if (!value || typeof value !== "object" || !Number.isSafeInteger(now)) return null;
  const { observedAt, rttMs, lossPermille, codec } = value as Partial<SessionQualityReading>;
  if (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) ||
      observedAt > now || now - observedAt >= SESSION_QUALITY_FRESH_MS ||
      !integerIn(rttMs, 0, 60_000) || !integerIn(lossPermille, 0, 1_000) || !isCodec(codec)) return null;
  return { observedAt, rttMs, lossPermille, codec };
}

// One local source per active assignment. Start a new source for replacement authority.
export function createSessionQuality(authority: SessionQualityAuthority, clock = Date.now) {
  const assigned = { ...authority };
  let active = true;
  let reading: SessionQualityReading | null = null;
  const clear = () => {
    active = false;
    reading = null;
  };
  return {
    publish(value: unknown) {
      const now = clock();
      if (!active || !isCurrentQualityAuthority(assigned, now)) return;
      const next = readFreshQuality(value, now);
      if (next && (!reading || next.observedAt >= reading.observedAt)) reading = next;
    },
    readSessionQuality(principal: SessionQualityPrincipal, assignmentId: string) {
      const now = clock();
      if (!active || principal !== assigned.principal || assignmentId !== assigned.assignmentId ||
          !isCurrentQualityAuthority(assigned, now)) return null;
      return readFreshQuality(reading, now);
    },
    revoke: clear,
    stop: clear,
  };
}
