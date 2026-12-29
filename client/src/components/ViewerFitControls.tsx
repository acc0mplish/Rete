import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { RemoteSession } from "../lib/session";
import type { ViewerFitPlan } from "../lib/viewer-fit";
import "./viewerFit.css";

const copy = {
  en: {
    preview: "Fit temporarily to this window",
    apply: "Apply to viewer",
    cancel: "Cancel preview",
    undo: "Restore previous view",
    restored: "Previous view restored.",
    conflict: "The view or session changed. Preview again when available.",
    unavailable: "Temporary fit requires control of a ready, single virtual display.",
    pending: "The virtual display is not ready.",
    failed: "The virtual display reported a setup problem.",
    driverHint: "Ask an administrator to check the virtual display driver installation and permissions on the Windows host.",
    scaleHint: "Windows could not apply the virtual display scale. Check the current scale on the Windows host before retrying.",
    shared: "Temporary fit is unavailable while the virtual display is shared.",
    absent: "No virtual display support information for this session.",
    previewSize: "Preview size",
    applied: "Temporary fit applied.",
    currentSize: "Current viewer size",
    remote: "Remote resolution, scale, and rotation stay the same.",
    physical: "physical px",
  },
  ko: {
    preview: "이 창에 임시 맞춤",
    apply: "뷰어에 적용",
    cancel: "미리보기 취소",
    undo: "이전 보기 복원",
    restored: "이전 보기를 복원했습니다.",
    conflict: "보기 또는 세션이 바뀌었습니다. 가능할 때 다시 미리 보세요.",
    unavailable: "임시 맞춤에는 준비된 단일 가상 화면과 제어 권한이 필요합니다.",
    pending: "가상 화면이 아직 준비되지 않았습니다.",
    failed: "가상 화면 설정에 문제가 보고되었습니다.",
    driverHint: "관리자에게 Windows 호스트의 가상 화면 드라이버 설치 상태와 권한을 확인해 달라고 요청하세요.",
    scaleHint: "Windows에서 가상 화면 배율을 적용하지 못했습니다. 다시 시도하기 전에 Windows 호스트의 현재 배율을 확인하세요.",
    shared: "가상 화면을 공유하는 동안에는 임시 맞춤을 사용할 수 없습니다.",
    absent: "현재 세션의 가상 화면 지원 정보 없음",
    previewSize: "미리보기 크기",
    applied: "임시 맞춤을 적용했습니다.",
    currentSize: "현재 뷰어 크기",
    remote: "원격 해상도, 배율, 회전은 그대로 유지됩니다.",
    physical: "물리 px",
  },
};

const noSubscription = () => () => {};
const initialVersion = () => 0;
type Preview = { session: RemoteSession; plan: ViewerFitPlan };

export function ViewerFitSupportNote({ lang }: { lang: "ko" | "en" }) {
  const words = copy[lang];
  return (
    <div className="dd-foot muted small viewer-fit-note" role="status">
      {words.absent}
      <div data-testid="viewer-fit-driver-hint">{words.driverHint}</div>
    </div>
  );
}

export function ViewerFitControls({ s, lang }: { s: RemoteSession; lang: "ko" | "en" }) {
  useSyncExternalStore(s.subscribe ?? noSubscription, s.getVersion ?? initialVersion, initialVersion);
  const words = copy[lang];
  const statusId = useId();
  const root = useRef<HTMLDivElement | null>(null);
  const active = useRef<Preview | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failedSession, setFailedSession] = useState<RemoteSession | null>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    root.current = node;
    if (!node && active.current?.session === s) {
      const { plan } = active.current;
      active.current = null;
      s.cancelViewerFit(plan);
    }
  }, [s]);
  const state = s.viewerFitState;
  const ticket = state === "applied" ? s.viewerFitTicket : null;
  const available = s.canFitViewer;
  const current = preview?.session === s ? preview : null;
  const plan = available && !ticket ? current?.plan : undefined;
  useEffect(() => {
    if (plan && root.current?.ownerDocument.activeElement === previewButton.current) {
      applyButton.current?.focus();
    }
  }, [plan]);
  const appliedSize = ticket ? s.viewerFitSize : null;
  const displayState = s.virtualDisplay?.state;
  const layout = s.virtualLayout;
  const layoutState = layout?.state;
  const activeLayoutFailed = layout?.monitors.length
    && (layoutState === "failed" || layoutState === "scaleFailed");
  const reported = displayState === "shared" || layoutState === "shared"
    ? "shared"
    : displayState === "ready" && activeLayoutFailed ? layoutState : displayState ?? layoutState;
  const reason = reported === "shared" ? words.shared
    : reported === "failed" ? words.failed
    : reported === "scaleFailed" ? words.scaleHint
    : reported && reported !== "ready" ? words.pending
    : words.unavailable;

  const cancel = () => {
    if (!root.current || !current || active.current !== current) return;
    active.current = null;
    setPreview(null);
    s.cancelViewerFit(current.plan);
    previewButton.current?.focus();
  };

  return (
    <div className="viewer-fit" ref={attach} onKeyDown={(event) => {
      if (event.key === "Escape" && current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    }}>
      <div id={statusId} className="field-hint viewer-fit-note" role="status" data-testid="viewer-fit-status">
        {state === "applied" && words.applied}
        {appliedSize && <div>{words.currentSize} · {appliedSize.width} × {appliedSize.height} {words.physical} · {appliedSize.percent}%</div>}
        {(state === "applied" || plan) && <div>{words.remote}</div>}
        {plan && <>
          <div>{words.previewSize} · {plan.width} × {plan.height} {words.physical} · {plan.percent}%</div>
          <div>{lang === "ko" ? "원격 화면" : "Remote display"} · {plan.sourceWidth} × {plan.sourceHeight} · {plan.scale}%</div>
        </>}
        {!plan && state !== "applied" && (failedSession === s || state === "conflict") && <div>{words.conflict}</div>}
        {!plan && state === "restored" && failedSession !== s && <div>{words.restored}</div>}
        {(!available || reported === "shared") && (
          <div data-testid={reported === "scaleFailed" ? "viewer-fit-scale-hint" : undefined}>
            {reason}
            {reported === "failed" && s.hostPlatform === "windows" &&
              <div data-testid="viewer-fit-driver-hint">{words.driverHint}</div>}
          </div>
        )}
      </div>
      <div className="viewer-fit-actions">
        {!ticket && <button type="button" className="ghost-btn small" ref={previewButton}
          data-testid="viewer-fit-preview" disabled={!available} aria-describedby={statusId}
          onClick={(event) => {
            if (!root.current?.contains(event.currentTarget) || !s.canFitViewer || s.viewerFitTicket) return;
            const next = s.viewerFitPlan();
            active.current = next ? { session: s, plan: next } : null;
            setPreview(active.current);
            setFailedSession(next ? null : s);
          }}>{words.preview}</button>}
        {plan && <button type="button" className="primary-btn" ref={applyButton} data-testid="viewer-fit-apply"
          aria-describedby={statusId} onClick={(event) => {
            if (!root.current?.contains(event.currentTarget) || active.current?.plan !== plan) return;
            active.current = null;
            setPreview(null);
            if (s.applyViewerFit(plan)) setFailedSession(null);
            else {
              s.cancelViewerFit(plan);
              setFailedSession(s);
              previewButton.current?.focus();
            }
          }}>{words.apply}</button>}
        {current && <button type="button" className="text-btn" data-testid="viewer-fit-cancel"
          onClick={cancel}>{words.cancel}</button>}
        {ticket && <button type="button" className="ghost-btn small" data-testid="viewer-fit-undo"
          disabled={!available} aria-describedby={statusId} onClick={(event) => {
            if (!root.current?.contains(event.currentTarget) || s.viewerFitTicket !== ticket || !s.canFitViewer) return;
            setFailedSession(s.undoViewerFit(ticket) ? null : s);
          }}>{words.undo}</button>}
      </div>
    </div>
  );
}
