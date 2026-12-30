import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isCurrentQualityAuthority, readFreshQuality, SESSION_QUALITY_FRESH_MS,
  type SessionQualityAuthority, type SessionQualityPrincipal,
  type SessionQualityReader, type SessionQualityReading,
} from "../../../management/sessionQuality.ts";
import "./sessionQuality.css";

const labels = {
  en: {
    heading: "Session quality", read: "Read quality", pending: "Reading session quality.",
    unavailable: "Current session quality is unavailable.", ready: "Session quality updated.",
    observed: "Observed at (UTC)", rtt: "Round-trip time", loss: "Packet loss", codec: "Codec",
  },
  ko: {
    heading: "세션 품질", read: "품질 조회", pending: "세션 품질을 조회하는 중입니다.",
    unavailable: "현재 세션 품질을 확인할 수 없습니다.", ready: "세션 품질을 갱신했습니다.",
    observed: "관측 시각 (UTC)", rtt: "왕복 지연", loss: "패킷 손실", codec: "코덱",
  },
};

type Scope = Readonly<{
  authority: SessionQualityAuthority;
  read: SessionQualityReader;
}>;

type Result = { scope: Scope; reading: SessionQualityReading | null };
type Request = { scope: Scope };

export function SessionQuality({ language, activeSessionId, principal, authority, readSessionQuality }: {
  language: keyof typeof labels;
  activeSessionId: string | null;
  principal: SessionQualityPrincipal | null;
  authority: SessionQualityAuthority | null;
  readSessionQuality: SessionQualityReader;
}) {
  const heading = useId();
  const scope = useMemo<Scope | null>(() =>
    authority && principal === authority.principal && activeSessionId === authority.sessionId
      ? { authority, read: readSessionQuality } : null,
  [activeSessionId, principal, authority, readSessionQuality]);
  const current = useRef<Scope | null>(null);
  const request = useRef<Request | null>(null);
  const [pending, setPending] = useState<Request | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [, tick] = useState(0);
  const now = Date.now();
  const allowed = scope && isCurrentQualityAuthority(scope.authority, now);
  const reading = allowed && result?.scope === scope ? readFreshQuality(result.reading, now) : null;
  const busy = allowed && pending?.scope === scope;
  const deadline = allowed ? Math.min(scope.authority.expiresAt,
    reading ? reading.observedAt + SESSION_QUALITY_FRESH_MS : Infinity) : null;

  useLayoutEffect(() => {
    current.current = scope;
    setPending(null);
    setResult(null);
    return () => {
      current.current = null;
      request.current = null;
    };
  }, [scope]);

  useLayoutEffect(() => {
    if (deadline === null) return;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () => {
      clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        timer = setTimeout(refresh, Math.min(remaining, 2_147_483_647));
        return;
      }
      setResult(previous => previous && { scope: previous.scope, reading: null });
      tick(value => value + 1);
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [deadline]);

  async function read() {
    if (!scope || scope !== current.current || request.current ||
        !isCurrentQualityAuthority(scope.authority, Date.now())) return;
    const token = { scope };
    request.current = token;
    setPending(token);
    setResult(null);
    let value: SessionQualityReading | null = null;
    try {
      const raw = await scope.read(scope.authority.principal, scope.authority.assignmentId);
      if (request.current !== token) return;
      value = readFreshQuality(raw, Date.now());
    } catch {
      // The caller's error may contain private details.
    }
    if (request.current !== token) return;
    request.current = null;
    setPending(null);
    if (isCurrentQualityAuthority(scope.authority, Date.now())) setResult({ scope, reading: value });
  }

  if (!allowed) return null;
  const copy = labels[language];
  const observed = reading && new Date(reading.observedAt);
  const iso = observed && Number.isFinite(observed.getTime()) ? observed.toISOString() : undefined;
  return (
    <section className="mgmt-session-quality" aria-labelledby={heading} lang={language}>
      <h3 id={heading}>{copy.heading}</h3>
      <button type="button" aria-disabled={Boolean(busy)} onClick={() => void read()}>{copy.read}</button>
      <p role="status">{busy ? copy.pending : reading ? copy.ready : result?.scope === scope ? copy.unavailable : ""}</p>
      {reading && <dl>
        <div><dt>{copy.observed}</dt><dd>{iso ? <time dateTime={iso}>{iso}</time> : reading.observedAt}</dd></div>
        <div><dt>{copy.rtt}</dt><dd>{reading.rttMs} ms</dd></div>
        <div><dt>{copy.loss}</dt><dd>{reading.lossPermille} ‰</dd></div>
        <div><dt>{copy.codec}</dt><dd>{reading.codec}</dd></div>
      </dl>}
    </section>
  );
}
