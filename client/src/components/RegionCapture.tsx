import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import type { CaptureCapability, CaptureScope } from "../lib/capture-access";
import { canvasPoint, cropRegion, type Point } from "../lib/capture-annotation";
import { bindRegionCapture, type CaptureClipboard, type CaptureOutcome } from "../lib/region-capture";
import "./regionCapture.css";

const copy = {
  en: {
    title: "Capture annotation", whole: "Whole frame", crop: "Select region",
    line: "Draw line", rectangle: "Draw rectangle", copy: "Copy image", cancel: "Cancel",
    inactive: "Capture session, surface, or grant is no longer current.",
    consent: "Capture requires explicit session consent.",
    module: "Capture and clipboard image modules must both be allowed.",
    policy: "Clipboard policy does not allow image copy.",
    protection: "Capture protection is unknown.", watermark: "This surface requires a watermark.",
    size: "Frame exceeds capture size limits or is empty.", unavailable: "Capture is unavailable.",
    copied: "Image copied.", cancelled: "Capture cancelled.", copyFailed: "Image copy failed.",
    copying: "Copying image…", canvas: "Synthetic capture preview",
  },
  ko: {
    title: "캡처 주석", whole: "전체 화면", crop: "영역 선택",
    line: "선 그리기", rectangle: "사각형 그리기", copy: "이미지 복사", cancel: "취소",
    inactive: "캡처 세션, 표면 또는 승인이 더 이상 유효하지 않습니다.",
    consent: "캡처하려면 세션에서 명시적으로 동의해야 합니다.",
    module: "캡처와 클립보드 이미지 모듈이 모두 허용되어야 합니다.",
    policy: "클립보드 정책이 이미지 복사를 허용하지 않습니다.",
    protection: "캡처 보호 정책을 확인할 수 없습니다.", watermark: "이 표면에는 워터마크가 필요합니다.",
    size: "프레임이 캡처 크기 제한을 초과했거나 비어 있습니다.", unavailable: "캡처를 사용할 수 없습니다.",
    copied: "이미지를 복사했습니다.", cancelled: "캡처를 취소했습니다.", copyFailed: "이미지 복사에 실패했습니다.",
    copying: "이미지 복사 중…", canvas: "합성 캡처 미리 보기",
  },
};

type Tool = "crop" | "line" | "rectangle";

export default function RegionCapture({ scope, capability, clipboard, lang }: {
  scope: CaptureScope;
  capability: CaptureCapability;
  clipboard: CaptureClipboard;
  lang: "ko" | "en";
}) {
  const { sessionId, surfaceId, grantId } = scope;
  const labels = copy[lang];
  const canvas = useRef<HTMLCanvasElement>(null);
  const binding = useRef<ReturnType<typeof bindRegionCapture> | undefined>(undefined);
  const drag = useRef<{ id: number; from: Point; tool: Tool } | undefined>(undefined);
  const [tool, setTool] = useState<Tool>("crop");
  const [outcome, setOutcome] = useState<CaptureOutcome>();
  const [busy, setBusy] = useState(false);

  function endDrag(target: HTMLCanvasElement) {
    const gesture = drag.current;
    drag.current = undefined;
    if (gesture && target.hasPointerCapture(gesture.id)) target.releasePointerCapture(gesture.id);
  }

  useLayoutEffect(() => {
    const target = canvas.current;
    if (!target) return;
    setBusy(false);
    setOutcome(undefined);
    const editor = bindRegionCapture(target, { sessionId, surfaceId, grantId }, capability, clipboard, (reason) => {
      endDrag(target);
      setBusy(false);
      setOutcome(reason);
    });
    binding.current = editor;
    return () => {
      binding.current = undefined;
      endDrag(target);
      editor.dispose();
    };
  }, [capability, clipboard, sessionId, surfaceId, grantId]);

  const unavailable = outcome !== undefined && outcome !== "copied" && outcome !== "copyFailed";
  const disabled = unavailable || busy;

  function point(event: PointerEvent<HTMLCanvasElement>) {
    const target = event.currentTarget;
    const bounds = target.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0
      ? canvasPoint({ x: event.clientX, y: event.clientY }, bounds, target.width, target.height)
      : undefined;
  }

  function color() {
    const target = canvas.current;
    return target && getComputedStyle(target).color || "#ffffff";
  }

  function begin(event: PointerEvent<HTMLCanvasElement>) {
    if (disabled || drag.current || event.button !== 0 || !event.isPrimary) return;
    const from = point(event);
    if (!from) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, from, tool };
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    endDrag(event.currentTarget);
    const to = point(event);
    if (!to || disabled) return;
    if (gesture.tool === "crop") {
      const crop = cropRegion(gesture.from, to);
      if (crop) binding.current?.render(crop, color());
    } else if (gesture.from.x !== to.x || gesture.from.y !== to.y) {
      binding.current?.annotate({ kind: gesture.tool, from: gesture.from, to }, color());
    }
  }

  async function copyImage() {
    const editor = binding.current;
    if (!editor || disabled) return;
    setBusy(true);
    const result = await editor.copy(color());
    if (binding.current === editor && !canvas.current?.hidden) {
      setOutcome(result);
      setBusy(false);
    }
  }

  return (
    <section className="rete-region-capture" aria-label={labels.title}>
      <div className="rete-region-capture-controls">
        <button type="button" disabled={disabled} onClick={() => binding.current?.render(undefined, color())}>
          {labels.whole}
        </button>
        {(["crop", "line", "rectangle"] as const).map((mode) => (
          <button type="button" key={mode} disabled={disabled} aria-pressed={tool === mode}
            onClick={() => setTool(mode)}>{labels[mode]}</button>
        ))}
        <button type="button" disabled={disabled} onClick={() => void copyImage()}>{labels.copy}</button>
        <button type="button" disabled={unavailable} onClick={() => binding.current?.cancel()}>{labels.cancel}</button>
      </div>
      <canvas ref={canvas} role="img" aria-label={labels.canvas} hidden width={0} height={0}
        onPointerDown={begin} onPointerUp={finish}
        onPointerCancel={(event) => {
          if (drag.current?.id === event.pointerId) endDrag(event.currentTarget);
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.id === event.pointerId) drag.current = undefined;
        }} />
      <div role="status">{busy ? labels.copying : outcome ? labels[outcome] : ""}</div>
    </section>
  );
}
