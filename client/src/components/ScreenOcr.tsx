import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { bindScreenOcr, type OcrEditorView, type OcrOptions } from "../lib/screen-ocr";
import OcrResultEditor from "./OcrResultEditor";
import type { OcrOutcome } from "../lib/ocr-policy";
import "./screenOcr.css";

const labels = {
  en: {
    title: "Local screen OCR",
    description: "Use a supplied synthetic sample only. Enter the region in sample pixels.",
    limitation: "Requires an approved sample and an offline platform recognizer. Copy also requires clipboard approval. These controls cannot constrain a modified client.",
    optIn: "Enable OCR for this sample",
    region: "Sample region",
    coordinates: ["Left", "Top", "Width", "Height"],
    recognize: "Recognize region",
    copy: "Copy text",
    cancel: "Cancel",
    working: "Working…",
    status: {
      inactive: "Sample authority is unavailable or expired.",
      recognizer: "Offline recognition is unavailable on this platform.",
      clipboard: "Clipboard approval or a local clipboard writer is unavailable.",
      optIn: "OCR is off for this sample.",
      region: "Enter a valid region within the sample.",
      consent: "Sample capture requires explicit consent.",
      module: "Sample capture is disabled by policy.",
      policy: "Action blocked by policy.",
      protection: "Sample protection is unknown.",
      watermark: "Protected samples cannot be recognized.",
      size: "Sample size is unsupported.",
      unavailable: "Sample access is unavailable.",
      noResult: "There is no text to copy.",
      busy: "An action is already running.",
      cancelled: "OCR cancelled.",
      failed: "OCR action failed.",
      empty: "No text was found in this region.",
      recognized: "Recognition complete.",
      copied: "Text copied.",
    },
  },
  ko: {
    title: "로컬 화면 문자 인식",
    description: "제공된 합성 표본만 사용합니다. 표본 픽셀 단위로 영역을 입력하세요.",
    limitation: "승인된 표본과 오프라인 인식기가 필요합니다. 복사에는 클립보드 승인도 필요합니다. 수정된 클라이언트에는 이 제한을 강제할 수 없습니다.",
    optIn: "이 표본의 문자 인식 켜기",
    region: "표본 영역",
    coordinates: ["왼쪽", "위쪽", "너비", "높이"],
    recognize: "영역 인식",
    copy: "텍스트 복사",
    cancel: "취소",
    working: "처리 중…",
    status: {
      inactive: "표본 권한이 없거나 만료되었습니다.",
      recognizer: "이 플랫폼에서 오프라인 문자 인식을 사용할 수 없습니다.",
      clipboard: "클립보드 승인 또는 로컬 클립보드 쓰기 기능이 없습니다.",
      optIn: "이 표본의 문자 인식이 꺼져 있습니다.",
      region: "표본 범위 안의 영역을 입력하세요.",
      consent: "표본 캡처에는 명시적 동의가 필요합니다.",
      module: "정책에 따라 표본 캡처를 사용할 수 없습니다.",
      policy: "정책에 따라 작업이 차단되었습니다.",
      protection: "표본 보호 상태를 확인할 수 없습니다.",
      watermark: "보호된 표본은 인식할 수 없습니다.",
      size: "지원하지 않는 표본 크기입니다.",
      unavailable: "표본에 접근할 수 없습니다.",
      noResult: "복사할 텍스트가 없습니다.",
      busy: "이미 작업을 처리 중입니다.",
      cancelled: "문자 인식을 취소했습니다.",
      failed: "문자 인식 작업에 실패했습니다.",
      empty: "이 영역에서 텍스트를 찾지 못했습니다.",
      recognized: "문자 인식을 완료했습니다.",
      copied: "텍스트를 복사했습니다.",
    },
  },
} satisfies Record<"en" | "ko", { status: Record<OcrOutcome, string> } & Record<string, unknown>>;

const emptyView: OcrEditorView = { pending: false, text: "", hasResult: false, editorKey: 0 };
const coordinates = ["x", "y", "width", "height"] as const;

export default function ScreenOcr({ lang, scope, capability, recognizer, clipboard, audit }: OcrOptions & {
  lang: "en" | "ko";
}) {
  const copy = labels[lang];
  const { sessionId, surfaceId, grantId } = scope ?? {};
  const form = useRef<HTMLFormElement>(null);
  const binding = useRef<ReturnType<typeof bindScreenOcr> | undefined>(undefined);
  const [optedIn, setOptedIn] = useState(false);
  const [view, setView] = useState(emptyView);

  useLayoutEffect(() => {
    const current = bindScreenOcr({
      scope: sessionId && surfaceId && grantId ? { sessionId, surfaceId, grantId } : undefined,
      capability, recognizer, clipboard, audit,
    }, setView);
    binding.current = current;
    setOptedIn(false);
    setView(emptyView);
    form.current?.reset();
    return () => {
      binding.current = undefined;
      current.dispose();
    };
  }, [sessionId, surfaceId, grantId, capability, recognizer, clipboard, audit]);

  function recognize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!event.nativeEvent.isTrusted) return;
    const data = new FormData(event.currentTarget);
    const coordinate = (name: string) => {
      const value = data.get(name);
      return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
    };
    void binding.current?.recognize({
      x: coordinate("x"), y: coordinate("y"),
      width: coordinate("width"), height: coordinate("height"),
    });
  }

  const hasSampleAuthority = !!(capability && sessionId && surfaceId && grantId);
  const status = view.status ?? (!recognizer ? "recognizer" : !hasSampleAuthority ? "inactive" : undefined);
  return (
    <section className="rete-screen-ocr" lang={lang} aria-label={copy.title}>
      <h2>{copy.title}</h2>
      <p>{copy.description}</p>
      <p>{copy.limitation}</p>
      <label>
        <input type="checkbox" checked={optedIn} disabled={!recognizer || !hasSampleAuthority}
          onChange={(event) => {
            if (!event.nativeEvent.isTrusted) return;
            setOptedIn(event.target.checked);
            binding.current?.setOptIn(event.target.checked);
          }} />
        {copy.optIn}
      </label>
      <form ref={form} onSubmit={recognize}>
        <fieldset disabled={!optedIn || view.pending} onChange={() => {
          if (view.hasResult || view.pending) binding.current?.cancel();
        }}>
          <legend>{copy.region}</legend>
          <div className="rete-screen-ocr-coordinates">
            {coordinates.map((name, index) => (
              <label key={name}>{copy.coordinates[index]}
                <input name={name} type="text" inputMode="numeric" autoComplete="off" />
              </label>
            ))}
          </div>
          <button type="submit">{copy.recognize}</button>
        </fieldset>
      </form>
      {view.hasResult && <OcrResultEditor key={view.editorKey} lang={lang} text={view.text}
        canEdit={() => binding.current?.canEdit() === true}
        onEdit={(text) => binding.current?.edit(text)} />}
      <div className="rete-screen-ocr-actions">
        <button type="button" disabled={!view.text.trim() || view.pending}
          onClick={(event) => { if (event.nativeEvent.isTrusted) void binding.current?.copy(); }}>
          {copy.copy}
        </button>
        <button type="button" disabled={!view.pending && !view.hasResult}
          onClick={() => binding.current?.cancel()}>{copy.cancel}</button>
      </div>
      <p role="status">{view.pending ? copy.working : status ? copy.status[status] : ""}</p>
    </section>
  );
}
