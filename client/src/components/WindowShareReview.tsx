import { useId, useState } from "react";
import {
  createWindowSharePreview,
  invalidatePreview,
  queuePreviewFrame,
  queuePreviewInput,
  refreshPreviewWindows,
  selectPreviewWindow,
  startPreviewShare, syncPreviewProps, restorePreviewPermission,
} from "../lib/window-share-preview.ts";
import type { SyntheticWindow } from "../lib/window-share-guard.ts";
import "./windowShareReview.css";

const COPY = {
  en: {
    title: "Single-window sharing review",
    intro: "Choose one synthetic window. Duplicate titles do not identify a window: the application, window identifier, and generation must all match.",
    unsupported: "Single-window sharing is not supported on this operating system. Use a supported Windows host to share one window.",
    list: "Synthetic window list",
    empty: "No synthetic windows are available. Select a window again when the list is refreshed.",
    untitled: "Untitled window", application: "Application", window: "Window", generation: "Generation",
    start: "Start sharing", hint: "Select one matching window to start sharing.",
    sharing: "Sharing the selected window in window view.",
    queued: (inputs: number, frames: number) => `Queued input: ${inputs}; queued frames: ${frames}.`,
    addInput: "Add synthetic input", addFrame: "Add synthetic frame",
    lock: "Simulate lock", close: "Close window", replace: "Replace window", revoke: "Revoke permission",
    restore: "Simulate permission restored", refresh: "Refresh window list",
    busy: "Stop sharing before changing the window.",
    mismatch: "That window did not match the current application, window identifier, and generation. Select it from the refreshed list.",
    reselect: {
      locked: "The window locked, so sharing stopped and queued input and frames were discarded. Select a window again to share.",
      closed: "The shared window closed, so sharing stopped and queued input and frames were discarded. Select a window again to share.",
      replaced: "The window changed or was replaced, so sharing stopped because the application, window identifier, and generation no longer matched, and queued input and frames were discarded. Select a window again.",
      permissionRevoked: "Screen recording permission was revoked, so sharing stopped and queued input and frames were discarded. Select a window again after permission is restored.",
    },
    auditTitle: "Audit summary",
    auditReason: { locked: "Window locked", closed: "Window closed", replaced: "Window replaced", permissionRevoked: "Permission revoked" },
    stopped: (reason: string) => `Sharing stopped: ${reason}.`,
    discarded: (inputs: number, frames: number) => `Discarded input: ${inputs}; discarded frames: ${frames}.`,
    noFullscreen: "Stays in window view. Full screen was not enabled automatically.",
    privacy: "Only the stop reason and counts are recorded. No titles, application names, input, or frame pixels are included.",
  },
  ko: {
    title: "단일 창 공유 검토",
    intro: "합성 창 하나를 선택합니다. 제목이 같아도 창을 구분하지 못하므로 애플리케이션, 창 식별자, 세대가 모두 일치해야 합니다.",
    unsupported: "이 운영체제에서는 단일 창 공유를 지원하지 않습니다. 단일 창을 공유하려면 지원되는 Windows 호스트를 사용하세요.",
    list: "합성 창 목록",
    empty: "사용할 수 있는 합성 창이 없습니다. 목록을 새로 고친 뒤 창을 다시 선택하세요.",
    untitled: "제목 없는 창", application: "애플리케이션", window: "창", generation: "세대",
    start: "공유 시작", hint: "일치하는 창을 하나 선택하면 공유를 시작합니다.",
    sharing: "선택한 창을 창 보기로 공유하는 중입니다.",
    queued: (inputs: number, frames: number) => `대기 입력 ${inputs}개, 대기 프레임 ${frames}개.`,
    addInput: "합성 입력 추가", addFrame: "합성 프레임 추가",
    lock: "잠금 시뮬레이션", close: "창 닫기", replace: "창 교체", revoke: "권한 철회",
    restore: "권한 복구 시뮬레이션", refresh: "창 목록 새로 고침",
    busy: "창을 바꾸려면 먼저 공유를 중단하세요.",
    mismatch: "현재 애플리케이션, 창 식별자, 세대와 일치하지 않습니다. 새로 고친 목록에서 선택하세요.",
    reselect: {
      locked: "창이 잠겨 공유를 중단하고 대기 중인 입력과 프레임을 모두 폐기했습니다. 공유하려면 창을 다시 선택하세요.",
      closed: "공유하던 창이 닫혀 공유를 중단하고 대기 중인 입력과 프레임을 모두 폐기했습니다. 공유하려면 창을 다시 선택하세요.",
      replaced: "창이 바뀌거나 교체되어 애플리케이션, 창 식별자, 세대가 더 이상 일치하지 않아 공유를 중단하고 대기 중인 입력과 프레임을 모두 폐기했습니다. 창을 다시 선택하세요.",
      permissionRevoked: "화면 기록 권한이 철회되어 공유를 중단하고 대기 중인 입력과 프레임을 모두 폐기했습니다. 권한을 복구한 뒤 창을 다시 선택하세요.",
    },
    auditTitle: "감사 요약",
    auditReason: { locked: "창 잠금", closed: "창 닫힘", replaced: "창 교체", permissionRevoked: "권한 철회" },
    stopped: (reason: string) => `공유 중단: ${reason}.`,
    discarded: (inputs: number, frames: number) => `폐기한 입력: ${inputs}개, 폐기한 프레임: ${frames}개.`,
    noFullscreen: "창 보기를 유지합니다. 전체 화면으로 자동 전환하지 않습니다.",
    privacy: "중단 사유와 개수만 기록합니다. 제목, 애플리케이션 이름, 입력, 프레임 픽셀은 포함하지 않습니다.",
  },
} as const;

export type WindowShareReviewProps = Readonly<{
  lang: "en" | "ko"; platform: string; windows: readonly SyntheticWindow[];
  refreshWindows?: readonly SyntheticWindow[];
}>;

export function WindowShareReview({ lang, platform, windows, refreshWindows = windows }: WindowShareReviewProps) {
  const [previous, setState] = useState(() => createWindowSharePreview({ platform, windows }));
  const id = useId();
  const state = syncPreviewProps(previous, { platform, windows });
  if (state !== previous) setState(state);
  const revoked = state.share.stopReason === "permissionRevoked";
  const words = COPY[lang];
  const share = state.share;
  const sharing = share.phase === "sharing";
  const target = share.target;
  const radioName = `${id}-window`;
  const selected = (window: SyntheticWindow) => target !== null
    && target.applicationId === window.applicationId && target.windowId === window.windowId
    && target.generation === window.generation;
  const failure = state.failure === "busy" ? words.busy
    : !revoked && state.failure !== null && state.failure !== "unsupportedOs" ? words.mismatch : null;
  const canStart = state.supported && !sharing && target !== null;

  return (
    <section className="window-share-review" aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-intro`} lang={lang} data-testid="window-share-review">
      <h2 id={`${id}-title`}>{words.title}</h2>
      <p id={`${id}-intro`}>{words.intro}</p>
      {!state.supported && (
        <p className="window-share-review__unsupported" role="status" data-testid="window-share-unsupported">
          {words.unsupported}
        </p>
      )}
      <fieldset className="window-share-review__list" disabled={!state.supported || sharing || revoked}>
        <legend>{words.list}</legend>
        {state.windows.length === 0 ? <p>{words.empty}</p> : (
          <ul className="window-share-review__options" role="list">
            {state.windows.map((window, index) => (
              <li key={`${window.applicationId}:${window.windowId}:${window.generation}:${index}`}>
                <label className="window-share-review__option">
                  <input type="radio" name={radioName} checked={selected(window)}
                    value={`${window.applicationId}:${window.windowId}:${window.generation}`}
                    data-testid={`window-share-option-${index}`}
                    onChange={() => setState(current => selectPreviewWindow(current, window))} />
                  <span className="window-share-review__text">
                    <span className="window-share-review__title">{window.title || words.untitled}</span>
                    <span className="window-share-review__meta">
                      {`${words.application}: ${window.applicationId} / ${words.window}: ${window.windowId} / ${words.generation}: ${window.generation}`}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      {failure !== null && (
        <p className="window-share-review__failure" role="alert" data-testid="window-share-selection-error">{failure}</p>
      )}
      <div className="window-share-review__actions">
        <button type="button" data-testid="window-share-start" disabled={!canStart}
          onClick={() => setState(startPreviewShare)}>{words.start}</button>
        {sharing && (
          <>
            <button type="button" data-testid="window-share-input"
              onClick={() => setState(current => queuePreviewInput(current, share.epoch, `input-${share.inputs.length + 1}`))}>
              {words.addInput}
            </button>
            <button type="button" data-testid="window-share-frame"
              onClick={() => setState(current => queuePreviewFrame(current, share.epoch, `frame-${share.frames.length + 1}`))}>
              {words.addFrame}
            </button>
            <button type="button" data-testid="window-share-lock"
              onClick={() => setState(current => invalidatePreview(current, "locked"))}>{words.lock}</button>
            <button type="button" data-testid="window-share-close"
              onClick={() => setState(current => invalidatePreview(current, "closed"))}>{words.close}</button>
            <button type="button" data-testid="window-share-replace"
              onClick={() => setState(current => invalidatePreview(current, "replaced"))}>{words.replace}</button>
            <button type="button" data-testid="window-share-revoke"
              onClick={() => setState(current => invalidatePreview(current, "permissionRevoked"))}>{words.revoke}</button>
          </>
        )}
        {revoked && state.supported && <button type="button" data-testid="window-share-restore"
          onClick={() => setState(restorePreviewPermission)}>{words.restore}</button>}
        <button type="button" data-testid="window-share-refresh" disabled={!state.supported}
          onClick={() => setState(current => refreshPreviewWindows(current, refreshWindows))}>{words.refresh}</button>
      </div>
      {sharing && (
        <>
          <p role="status" data-testid="window-share-status">{words.sharing}</p>
          <p role="status" data-testid="window-share-queue">{words.queued(share.inputs.length, share.frames.length)}</p>
        </>
      )}
      {!sharing && !revoked && state.supported && target === null && (
        <p className="window-share-review__hint" data-testid="window-share-hint">{words.hint}</p>
      )}
      {share.stopReason !== null && (
        <p className="window-share-review__reselect" role="alert" data-testid="window-share-reselect">
          {words.reselect[share.stopReason]}
        </p>
      )}
      {share.audit !== null && (
        <section className="window-share-review__audit" aria-labelledby={`${id}-audit`} data-testid="window-share-audit">
          <h3 id={`${id}-audit`}>{words.auditTitle}</h3>
          <p>{words.stopped(words.auditReason[share.audit.reason])}</p>
          <p data-testid="window-share-discarded">
            {words.discarded(share.audit.discardedInputs, share.audit.discardedFrames)}
          </p>
          <p>{words.noFullscreen}</p>
          <p>{words.privacy}</p>
        </section>
      )}
    </section>
  );
}
