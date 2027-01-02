import { useEffect, useRef, useState } from "react";

export type LiveTicketQualityTicket = {
  readonly id: string;
  readonly version: number;
  readonly state: string;
  readonly ownerId: string | null;
};

export type LiveTicketQualityProps = {
  readonly session: {
    readonly scopeRevision: string;
    readonly principal: { readonly id: string };
  };
  readonly ticket: LiveTicketQualityTicket;
  readonly onDenied?: (status: number) => void;
  readonly ko?: boolean;
};

const QUALITY_ENDPOINT = "/api/management/support-tickets";
const STALE_MS = 15000;
const POLL_MS = 2000;
const FETCH_TIMEOUT_MS = 5000;
const CODECS: readonly string[] = ["av1", "h265", "h264", "av1High", "riv"];

type QualitySample = {
  readonly sessionId: string;
  readonly observedAt: number;
  readonly codec: string;
  readonly rttMs: number;
  readonly lossPermille: number | null;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly target: { readonly codec: string; readonly fps: number } | null;
};

type QualityStatus = "loading" | "ready" | "unavailable" | "stale" | "invalid" | "denied" | "error";

type QualityView = {
  readonly key: string;
  readonly sample: QualitySample | null;
  readonly status: QualityStatus;
};

type EnvelopeResult =
  | { readonly kind: "ok"; readonly sample: QualitySample }
  | { readonly kind: "null" }
  | { readonly kind: "invalid" };

function qualityKey(scopeRevision: string, ticket: LiveTicketQualityTicket, principalId: string): string {
  return JSON.stringify([scopeRevision, principalId, ticket.id, ticket.version]);
}

const TARGET_KEYS: readonly string[] = ["codec", "fps"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isCodec(value: unknown): value is string {
  return typeof value === "string" && CODECS.includes(value);
}

// Mirrors the server's isSafeNonNegativeInteger: only safe integers pass, so
// fractions, NaN, infinities, strings, and missing values are rejected.
function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSample(value: unknown): QualitySample | null {
  if (!isPlainObject(value)) return null;
  const sessionId = value.sessionId;
  const observedAt = value.observedAt;
  const codec = value.codec;
  const rttMs = value.rttMs;
  const lossPermille = value.lossPermille;
  const fps = value.fps;
  const width = value.width;
  const height = value.height;
  const targetValue = value.target;

  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 200) return null;
  if (!isSafeNonNegativeInteger(observedAt)) return null;
  if (!isCodec(codec)) return null;
  if (!isSafeNonNegativeInteger(rttMs)) return null;
  // lossPermille must be an explicit JSON null (unknown) or a safe integer in
  // 0..1000 inclusive. A missing key, string, fraction, or infinity is invalid,
  // never coerced to null or rounded.
  if (lossPermille !== null) {
    if (!isSafeNonNegativeInteger(lossPermille) || lossPermille > 1000) return null;
  }
  if (!isSafeNonNegativeInteger(fps)) return null;
  if (!isSafeNonNegativeInteger(width) || !isSafeNonNegativeInteger(height)) return null;

  let target: { readonly codec: string; readonly fps: number } | null = null;
  if (targetValue !== null) {
    if (!isPlainObject(targetValue) || !hasExactKeys(targetValue, TARGET_KEYS)) return null;
    const targetCodec = targetValue.codec;
    const targetFps = targetValue.fps;
    if (!isCodec(targetCodec)) return null;
    if (!isSafeNonNegativeInteger(targetFps)) return null;
    target = { codec: targetCodec, fps: targetFps };
  }

  return {
    sessionId,
    observedAt,
    codec,
    rttMs,
    lossPermille,
    fps,
    width,
    height,
    target,
  };
}

function parseEnvelope(payload: unknown): EnvelopeResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { kind: "invalid" };
  const envelope = payload as Record<string, unknown>;
  if (!("sample" in envelope)) return { kind: "invalid" };
  if (envelope.sample === null) return { kind: "null" };
  const sample = parseSample(envelope.sample);
  return sample ? { kind: "ok", sample } : { kind: "invalid" };
}

function isFresh(sample: QualitySample, now: number): boolean {
  const age = now - sample.observedAt;
  return age >= 0 && age < STALE_MS;
}

function formatMetric(value: number): string {
  if (!Number.isFinite(value)) return "-";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatObserved(value: number, locale: "ko-KR" | "en-US" = "ko-KR"): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  try {
    return date.toLocaleString(locale, {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    return formatIso(value);
  }
}

function formatIso(value: number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

const STATUS_TEXT: Readonly<Record<QualityStatus, string>> = {
  loading: "품질 측정값을 확인하는 중입니다. · checking quality telemetry",
  ready: "실시간 품질 측정값 · live quality telemetry",
  unavailable: "표시할 품질 측정값이 없습니다. · no quality telemetry",
  stale: "측정값이 만료되었습니다. · measurement expired",
  invalid: "품질 측정값 형식이 올바르지 않습니다. · invalid quality telemetry",
  denied: "품질 측정값에 접근할 수 없습니다. · quality access denied",
  error: "품질 측정값을 불러오지 못했습니다. · quality telemetry unavailable",
};

type QualityCopy = {
  readonly locale: "ko-KR" | "en-US";
  readonly title: string;
  readonly measured: string;
  readonly resolution: string;
  readonly codec: string;
  readonly loss: string;
  readonly observedAt: string;
  readonly target: string;
  readonly targetCodec: string;
  readonly targetFps: string;
  readonly noTarget: string;
  readonly lossUnavailable: string;
  readonly hint: string;
  readonly status: Readonly<Record<QualityStatus, string>>;
};

const COPY_KO: QualityCopy = {
  locale: "ko-KR",
  title: "실시간 품질 측정",
  measured: "측정값",
  resolution: "해상도",
  codec: "코덱",
  loss: "손실률",
  observedAt: "관측 시각",
  target: "목표",
  targetCodec: "목표 코덱",
  targetFps: "목표 FPS",
  noTarget: "설정된 목표 없음",
  lossUnavailable: "측정 불가",
  hint: "이 값은 읽기 전용 관측 기록이며 원격 제어를 수행하지 않습니다.",
  status: {
    loading: "품질 측정값을 확인하는 중입니다.",
    ready: "실시간 품질 측정값",
    unavailable: "표시할 품질 측정값이 없습니다.",
    stale: "측정값이 만료되었습니다.",
    invalid: "품질 측정값 형식이 올바르지 않습니다.",
    denied: "품질 측정값에 접근할 수 없습니다.",
    error: "품질 측정값을 불러오지 못했습니다.",
  },
};

const COPY_EN: QualityCopy = {
  locale: "en-US",
  title: "Live quality telemetry (read-only)",
  measured: "Measured",
  resolution: "Resolution",
  codec: "Codec",
  loss: "Loss rate",
  observedAt: "Observed at",
  target: "Target (separate from measured)",
  targetCodec: "Target codec",
  targetFps: "Target FPS",
  noTarget: "No target configured",
  lossUnavailable: "Unavailable",
  hint: "This value is a read-only observation and does not perform remote control.",
  status: {
    loading: "Checking quality telemetry",
    ready: "Live quality telemetry",
    unavailable: "No quality telemetry",
    stale: "Measurement expired",
    invalid: "Invalid quality telemetry",
    denied: "Quality access denied",
    error: "Quality telemetry unavailable",
  },
};

export function LiveTicketQuality({ session, ticket, onDenied, ko }: LiveTicketQualityProps) {
  const principalId = session.principal.id;
  const eligible = ticket.state === "active" && ticket.ownerId !== null && ticket.ownerId === principalId;
  const currentKey = qualityKey(session.scopeRevision, ticket, principalId);
  const [view, setView] = useState<QualityView>({ key: currentKey, sample: null, status: "loading" });
  const deniedRef = useRef(onDenied);

  useEffect(() => {
    deniedRef.current = onDenied;
  }, [onDenied]);

  useEffect(() => {
    if (!eligible) return;
    const key = qualityKey(session.scopeRevision, ticket, principalId);
    const ticketId = ticket.id;
    const ticketVersion = ticket.version;
    const scopeRevision = session.scopeRevision;
    let live = true;
    let inFlight = false;
    let stopped = false;
    let pollId: number | null = null;
    let expiryId: number | null = null;
    let activeController: AbortController | null = null;
    let activeTimeoutId: number | null = null;
    let generation = 0;
    let shown: QualitySample | null = null;

    const clearExpiry = () => {
      if (expiryId !== null) {
        window.clearTimeout(expiryId);
        expiryId = null;
      }
    };

    const stopPolling = () => {
      if (pollId !== null) {
        window.clearInterval(pollId);
        pollId = null;
      }
    };

    const clearRequestTimeout = () => {
      if (activeTimeoutId !== null) {
        window.clearTimeout(activeTimeoutId);
        activeTimeoutId = null;
      }
    };

    const clearAll = (status: QualityStatus) => {
      shown = null;
      clearExpiry();
      if (live) setView({ key, sample: null, status });
    };

    const armExpiry = (sample: QualitySample) => {
      clearExpiry();
      const age = Math.max(0, Date.now() - sample.observedAt);
      const remaining = STALE_MS - age;
      if (remaining <= 0) {
        clearAll("stale");
        return;
      }
      expiryId = window.setTimeout(() => {
        if (!live || shown !== sample) return;
        clearAll("stale");
      }, remaining);
    };

    const run = async () => {
      if (!live || stopped || inFlight) return;
      if (shown && !isFresh(shown, Date.now())) {
        clearAll("stale");
      }
      inFlight = true;
      const myGeneration = ++generation;
      const controller = new AbortController();
      activeController = controller;
      let timedOut = false;
      activeTimeoutId = window.setTimeout(() => {
        if (!live || stopped) return;
        timedOut = true;
        controller.abort();
      }, FETCH_TIMEOUT_MS);
      try {
        const response = await fetch(QUALITY_ENDPOINT, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Rete-Scope-Revision": scopeRevision,
          },
          body: JSON.stringify({ action: "quality", id: ticketId, version: ticketVersion }),
          signal: controller.signal,
        });
        if (!live || stopped || myGeneration !== generation) return;
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          stopped = true;
          stopPolling();
          clearAll(response.status === 404 ? "error" : "denied");
          deniedRef.current?.(response.status);
          return;
        }
        if (!response.ok) {
          clearAll("error");
          return;
        }
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          if (!live || stopped || myGeneration !== generation) return;
          clearAll(timedOut || controller.signal.aborted ? "error" : "invalid");
          return;
        }
        if (!live || stopped || myGeneration !== generation) return;
        if (payload === undefined) {
          clearAll("invalid");
          return;
        }
        const parsed = parseEnvelope(payload);
        if (parsed.kind === "invalid") {
          clearAll("invalid");
          return;
        }
        if (parsed.kind === "null") {
          clearAll("unavailable");
          return;
        }
        if (!isFresh(parsed.sample, Date.now())) {
          clearAll("stale");
          return;
        }
        shown = parsed.sample;
        setView({ key, sample: parsed.sample, status: "ready" });
        armExpiry(parsed.sample);
      } catch {
        if (!live || stopped || myGeneration !== generation) return;
        clearAll("error");
      } finally {
        if (myGeneration === generation) {
          clearRequestTimeout();
          if (activeController === controller) activeController = null;
          inFlight = false;
        }
      }
    };

    setView({ key, sample: null, status: "loading" });
    void run();
    pollId = window.setInterval(() => {
      void run();
    }, POLL_MS);

    return () => {
      live = false;
      stopped = true;
      generation += 1;
      clearRequestTimeout();
      const controller = activeController;
      activeController = null;
      controller?.abort();
      stopPolling();
      clearExpiry();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible, session.scopeRevision, principalId, ticket.id, ticket.version]);

  if (!eligible) return null;

  const active = view.key === currentKey ? view : null;
  const sample = active?.sample ?? null;
  const status: QualityStatus = active?.status ?? "loading";
  const copy = ko === undefined ? null : ko ? COPY_KO : COPY_EN;
  const lang = ko === undefined ? "ko" : ko ? "ko" : "en";

  return (
    <div className="support-tickets__permissions support-tickets__quality" data-testid="ticket-quality"
      data-ticket-id={ticket.id} data-ticket-version={ticket.version} lang={lang}>
      <p className="support-tickets__permissions-title">
        {copy ? copy.title : (
          <>실시간 품질 측정 <span className="support-tickets__en" lang="en">Live quality telemetry (read-only)</span></>
        )}
      </p>
      {sample ? (
        <>
          <div className="support-tickets__quality-block">
            <p className="support-tickets__permissions-title">
              {copy ? copy.measured : (
                <>측정값 <span className="support-tickets__en" lang="en">Measured</span></>
              )}
            </p>
            <dl className="support-tickets__meta" data-testid="quality-measured">
              <div><dt>FPS</dt><dd>{formatMetric(sample.fps)} fps</dd></div>
              <div><dt>{copy ? copy.resolution : "해상도"}</dt><dd>{sample.width}×{sample.height}</dd></div>
              <div><dt>{copy ? copy.codec : "코덱"}</dt><dd>{sample.codec}</dd></div>
              <div><dt>RTT</dt><dd>{formatMetric(sample.rttMs)} ms</dd></div>
              <div>
                <dt>{copy ? copy.loss : "손실률"}</dt>
                <dd>
                  {sample.lossPermille === null
                    ? (copy ? copy.lossUnavailable : "측정 불가 · unavailable")
                    : `${formatMetric(sample.lossPermille)}‰ (${formatMetric(sample.lossPermille / 10)}%)`}
                </dd>
              </div>
              <div>
                <dt>{copy ? copy.observedAt : "관측 시각"}</dt>
                <dd>
                  <time dateTime={formatIso(sample.observedAt)}>
                    {formatObserved(sample.observedAt, copy?.locale ?? "ko-KR")}
                  </time>
                </dd>
              </div>
            </dl>
          </div>
          <div className="support-tickets__quality-block">
            <p className="support-tickets__permissions-title">
              {copy ? copy.target : (
                <>목표 <span className="support-tickets__en" lang="en">Target (separate from measured)</span></>
              )}
            </p>
            <dl className="support-tickets__meta" data-testid="quality-target">
              {sample.target ? (
                <>
                  <div><dt>{copy ? copy.targetCodec : "목표 코덱"}</dt><dd>{sample.target.codec}</dd></div>
                  <div><dt>{copy ? copy.targetFps : "목표 FPS"}</dt><dd>{formatMetric(sample.target.fps)} fps</dd></div>
                </>
              ) : (
                <div>
                  <dt>{copy ? copy.target : "목표"}</dt>
                  <dd>{copy ? copy.noTarget : "설정된 목표 없음 · no target"}</dd>
                </div>
              )}
            </dl>
          </div>
        </>
      ) : (
        <p className="support-tickets__hint" role="status" data-testid="quality-status" data-status={status}>
          {copy ? copy.status[status] : STATUS_TEXT[status]}
        </p>
      )}
      <p className="support-tickets__hint">
        {copy ? copy.hint : "이 값은 읽기 전용 관측 기록이며 원격 제어를 수행하지 않습니다. · read-only observation"}
      </p>
    </div>
  );
}
