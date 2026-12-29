import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
  CODEC_LABELS, codecObservationDevice, currentCodecObservation,
  type CodecObservationReader, type CodecObservation as CodecDetail, type FailureCategory,
} from "../../../management/codecObservation.ts";
import "./codecObservation.css";

const copy = {
  ko: {
    title: "코덱 지원 관측",
    intro: "기기별 현재 코덱, 지원 여부와 허용된 실패 범주만 표시합니다.",
    deviceId: "기기 ID",
    read: "조회",
    hint: "합성 기기 ID(test-… 또는 fixture-…)를 입력하세요.",
    invalid: "합성 기기 ID 형식을 확인하세요.",
    loading: "조회 중입니다.",
    failed: "코덱 지원 근거를 조회할 수 없습니다.",
    denied: "이 기기의 코덱 지원 근거 조회가 거부되었습니다.",
    current: "현재 코덱",
    support: "지원 여부",
    failure: "허용된 실패 범주",
    unreported: "미보고",
    supported: "지원",
    unsupported: "미지원",
    noFailure: "해당 없음",
    categoryUnreported: "범주 미보고",
    categories: {
      bothMissing: "양쪽 미지원",
      decoderMissing: "제어기 디코더 없음",
      hostMissing: "호스트 인코더 없음",
      encoderMissing: "호스트 인코더 보고 없음",
      probeFailed: "지원 확인 실패",
    } satisfies Record<FailureCategory, string>,
  },
  en: {
    title: "Codec support observation",
    intro: "Shows only the current codec, support status and allowed failure category for each device.",
    deviceId: "Device ID",
    read: "Read",
    hint: "Enter a synthetic device ID (test-… or fixture-…).",
    invalid: "Check the synthetic device ID format.",
    loading: "Reading codec support.",
    failed: "Codec support evidence is unavailable.",
    denied: "Codec support lookup for this device was denied.",
    current: "Current codec",
    support: "Support",
    failure: "Allowed failure category",
    unreported: "Unreported",
    supported: "Supported",
    unsupported: "Unsupported",
    noFailure: "Not applicable",
    categoryUnreported: "Category unreported",
    categories: {
      bothMissing: "Missing on both sides",
      decoderMissing: "Controller decoder missing",
      hostMissing: "Host encoder missing",
      encoderMissing: "Host encoder report missing",
      probeFailed: "Support check failed",
    } satisfies Record<FailureCategory, string>,
  },
};

type Locale = keyof typeof copy;
type ErrorKind = "invalid" | "failed" | "denied";
type Props = {
  locale: Locale;
  scopeKey: string;
  scopeRevision: number;
  reader: CodecObservationReader;
};

function denied(reason: unknown): boolean {
  if (typeof reason !== "object" || reason === null || !("status" in reason)) return false;
  return (reason as { status?: unknown }).status === 403 || (reason as { status?: unknown }).status === 404;
}

export function CodecObservation(props: Props) {
  return <CodecObservationPanel key={JSON.stringify([props.scopeKey, props.scopeRevision])} {...props} />;
}

function CodecObservationPanel({ locale, scopeRevision, reader }: Props) {
  const labels = copy[locale];
  const headingId = useId();
  const [deviceId, setDeviceId] = useState("");
  const [detail, setDetail] = useState<CodecDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ErrorKind | null>(null);
  const pending = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => pending.current?.abort(), []);

  function clear() {
    pending.current?.abort();
    pending.current = null;
    setDetail(null);
    setLoading(false);
    setError(null);
  }

  async function read(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clear();
    const id = codecObservationDevice(deviceId);
    if (id === null) {
      setError("invalid");
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const response = await reader.detail(id, controller.signal);
      if (controller.signal.aborted) return;
      const current = currentCodecObservation(response, scopeRevision, id);
      if (current === null) {
        setError("failed");
        return;
      }
      setDetail(current);
    } catch (reason) {
      if (!controller.signal.aborted) setError(denied(reason) ? "denied" : "failed");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }

  const evidence = detail?.evidence;
  const category = evidence?.failureCategory ?? null;
  const failure = evidence === null || evidence === undefined ? labels.unreported
    : evidence.supported ? labels.noFailure
    : category === null ? labels.categoryUnreported
    : labels.categories[category];

  return (
    <section className="codec-observation" role="region" lang={locale} aria-labelledby={headingId}>
      <h2 id={headingId}>{labels.title}</h2>
      <p>{labels.intro}</p>
      <form onSubmit={read} noValidate>
        <label>{labels.deviceId}
          <input value={deviceId} maxLength={64} autoComplete="off" spellCheck={false}
            aria-describedby={`${headingId}-hint`}
            onChange={event => { clear(); setDeviceId(event.target.value); }} />
        </label>
        <button type="submit">{labels.read}</button>
        <p id={`${headingId}-hint`} className="codec-observation__hint">{labels.hint}</p>
      </form>
      {error && <p role="alert" className="codec-observation__error">{labels[error]}</p>}
      <div role="status" aria-busy={loading}>
        {loading && <p>{labels.loading}</p>}
        {detail && (
          <div className="codec-observation__evidence">
            <h3>{labels.deviceId} · {detail.deviceId}</h3>
            <dl>
              <dt>{labels.current}</dt>
              <dd data-testid="codec-current">
                {evidence === null || evidence === undefined ? labels.unreported : CODEC_LABELS[evidence.codec]}
              </dd>
              <dt>{labels.support}</dt>
              <dd data-testid="codec-support">
                {evidence === null || evidence === undefined ? labels.unreported
                  : evidence.supported ? labels.supported : labels.unsupported}
              </dd>
              <dt>{labels.failure}</dt>
              <dd data-testid="codec-failure">{failure}</dd>
            </dl>
          </div>
        )}
      </div>
    </section>
  );
}
