import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api";
import { useLang } from "../lib/i18n";
import {
  QR_QUIET_ZONE,
  qrGeometry,
  requestPrivateEntry,
  type PrivateEntry,
  type PrivateEntryFailure,
} from "../lib/private-viewer-entry";
import "./privateViewerEntry.css";

const COPY = {
  en: {
    title: "Private viewer link and QR",
    description: "Load the HTTPS address on this console's origin and show it as a QR code. It is requested only when you ask, and no external QR service is used.",
    load: "Load private viewer address",
    loading: "Loading private viewer address…",
    label: "Private viewer address without a token",
    hint: "Scanning the QR code opens this console's HTTPS origin. The address does not include a session token.",
    retry: "Retry",
    refresh: "Reload",
    qr: (origin: string) => `QR code for the private viewer address ${origin}`,
    errors: {
      unavailable: "The private viewer address is not configured or available on this server. Ask your administrator to check the setting.",
      auth: "Sign in to the management server, then retry.",
      forbidden: "This origin cannot request the private viewer address. Open the console on the configured HTTPS origin and retry.",
      invalid: "The server returned an invalid address or QR code. Retry.",
      server: "The management server could not provide the private viewer address. Retry.",
      network: "Could not load the private viewer address. Check your connection, then retry.",
    },
  },
  ko: {
    title: "사설 HTTPS 뷰어 링크와 QR",
    description: "이 콘솔과 같은 HTTPS 출처의 주소를 요청할 때만 불러와 QR 코드로 표시합니다. 외부 QR 서비스는 사용하지 않습니다.",
    load: "사설 뷰어 주소 불러오기",
    loading: "사설 뷰어 주소를 불러오는 중…",
    label: "토큰 없는 사설 뷰어 주소",
    hint: "QR 코드를 스캔하면 이 콘솔의 같은 HTTPS 출처로 이동합니다. 주소에는 세션 토큰이 포함되지 않습니다.",
    retry: "다시 시도",
    refresh: "다시 불러오기",
    qr: (origin: string) => `사설 뷰어 주소 QR 코드: ${origin}`,
    errors: {
      unavailable: "이 서버에는 사설 뷰어 주소가 설정되지 않았거나 사용할 수 없습니다. 관리자에게 설정을 확인하세요.",
      auth: "관리 서버에 로그인한 뒤 다시 시도하세요.",
      forbidden: "현재 출처에서는 사설 뷰어 주소를 요청할 수 없습니다. 설정된 HTTPS 출처에서 다시 시도하세요.",
      invalid: "서버가 올바르지 않은 주소나 QR 코드를 반환했습니다. 다시 시도하세요.",
      server: "관리 서버가 사설 뷰어 주소를 제공하지 못했습니다. 다시 시도하세요.",
      network: "사설 뷰어 주소를 불러오지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.",
    },
  },
} as const;

type EntryState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "ready"; entry: PrivateEntry }
  | { phase: "error"; reason: PrivateEntryFailure };

export function PrivateViewerEntry() {
  const lang = useLang();
  const headingId = useId();
  const [state, setState] = useState<EntryState>({ phase: "idle" });
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const web = api.kind === "web";

  useEffect(() => () => {
    sequence.current++;
    controller.current?.abort();
  }, []);

  if (!web) return null;

  const text = COPY[lang];
  const qr = state.phase === "ready" ? qrGeometry(state.entry.rows) : null;

  function load() {
    controller.current?.abort();
    const current = new AbortController();
    const id = ++sequence.current;
    controller.current = current;
    setState({ phase: "loading" });
    void requestPrivateEntry(current.signal, window.location.origin).then((result) => {
      if (id !== sequence.current || current.signal.aborted) return;
      setState(result.ok
        ? { phase: "ready", entry: result.entry }
        : { phase: "error", reason: result.reason });
    });
  }

  return (
    <section className="private-viewer-entry" aria-labelledby={headingId} data-testid="private-viewer-entry">
      <h3 id={headingId}>{text.title}</h3>
      <p>{text.description}</p>
      {state.phase === "idle" && (
        <button type="button" data-testid="private-entry-load" onClick={load}>{text.load}</button>
      )}
      {state.phase === "loading" && (
        <p role="status" data-testid="private-entry-status">{text.loading}</p>
      )}
      {state.phase === "error" && (
        <div className="private-viewer-entry__failure">
          <p role="alert" data-testid="private-entry-error">{text.errors[state.reason]}</p>
          <button type="button" data-testid="private-entry-retry" onClick={load}>{text.retry}</button>
        </div>
      )}
      {state.phase === "ready" && qr !== null && (
        <>
          <p className="private-viewer-entry__label">{text.label}</p>
          <p className="private-viewer-entry__origin" data-testid="private-entry-origin">
            <code>{state.entry.origin}</code>
          </p>
          <div className="private-viewer-entry__qr">
            <svg
              data-testid="private-entry-qr"
              role="img"
              aria-label={text.qr(state.entry.origin)}
              width={qr.extent}
              height={qr.extent}
              viewBox={qr.viewBox}
              shapeRendering="crispEdges"
            >
              <rect
                x={-QR_QUIET_ZONE}
                y={-QR_QUIET_ZONE}
                width={qr.extent}
                height={qr.extent}
                fill="#ffffff"
              />
              <path d={qr.path} fill="#000000" />
            </svg>
          </div>
          <p>{text.hint}</p>
          <button type="button" data-testid="private-entry-refresh" onClick={load}>{text.refresh}</button>
        </>
      )}
    </section>
  );
}
