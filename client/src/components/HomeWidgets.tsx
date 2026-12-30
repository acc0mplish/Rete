import { useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from "react";
import "./homeWidgets.css";

type Lang = "ko" | "en";
type Layout = { swapped: boolean; showHistory: boolean };
type View = { layout: Layout; failed: boolean };
type State = { saved: Layout; draft: Layout; loadFailed: boolean; saveFailed: boolean };
type Props = { host: ReactNode; connect: ReactNode; history: ReactNode; lang: Lang; groups?: ReactNode };

const KEY = "rete.home-layout.v1";
const VERSION = 1;
const DEFAULTS: Layout = { swapped: false, showHistory: true };
const TEXT = {
  ko: {
    settings: "위젯 배치", swap: "호스트와 연결 영역 바꾸기", history: "기록 표시",
    reset: "초기화", apply: "적용", cancel: "취소", retry: "다시 시도",
    preview: "미리보기 중 — 적용하거나 취소하세요",
    failed: "레이아웃이 저장되지 않음", loadFailed: "저장된 레이아웃을 읽지 못함",
    groups: "그룹 세션", recent: "최근 연결",
    groupsEmpty: "아직 그룹 세션이 없습니다.",
    recentHidden: "최근 연결 숨김", revealRecent: "최근 연결 표시",
    recentOff: "로컬 기록이 꺼져 있습니다.",
  },
  en: {
    settings: "Widget layout", swap: "Swap host and connect", history: "Show history",
    reset: "Reset", apply: "Apply", cancel: "Cancel", retry: "Retry",
    preview: "Previewing — apply or cancel",
    failed: "Layout not saved", loadFailed: "Saved layout could not be loaded",
    groups: "Group sessions", recent: "Recent connections",
    groupsEmpty: "No group sessions yet.",
    recentHidden: "Recent connections hidden", revealRecent: "Show recent connections",
    recentOff: "Local history is off",
  },
} as const;

function sameLayout(a: Layout, b: Layout): boolean {
  return a.swapped === b.swapped && a.showHistory === b.showHistory;
}

function parse(raw: string | null): Layout | null {
  if (raw === null) return DEFAULTS;
  const data: unknown = JSON.parse(raw);
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const value = data as Record<string, unknown>;
  if (value.v !== VERSION || typeof value.swapped !== "boolean" || typeof value.showHistory !== "boolean") return null;
  return { swapped: value.swapped, showHistory: value.showHistory };
}

function readLayout(): View {
  try {
    if (typeof globalThis.localStorage === "undefined") return { layout: DEFAULTS, failed: false };
    const layout = parse(globalThis.localStorage.getItem(KEY));
    return layout ? { layout, failed: false } : { layout: DEFAULTS, failed: true };
  } catch {
    return { layout: DEFAULTS, failed: true };
  }
}

function writeLayout(layout: Layout): boolean {
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify({ v: VERSION, swapped: layout.swapped, showHistory: layout.showHistory }));
    return true;
  } catch {
    return false;
  }
}

export function HomeWidgets({ host, connect, history, lang, groups }: Props) {
  const [state, setState] = useState<State>(() => {
    const initial = readLayout();
    return { saved: initial.layout, draft: initial.layout, loadFailed: initial.failed, saveFailed: false };
  });
  const text = TEXT[lang];
  const hasHost = host != null;
  const hasConnect = connect != null;
  const hasHistory = history != null;
  const canSwap = hasHost && hasConnect;
  const showTools = canSwap || hasHistory;
  const { saved, draft } = state;
  const dirty = !sameLayout(draft, saved);
  const hasPendingWork = dirty || state.saveFailed;
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const failedWrite = useRef<"apply" | "reveal" | null>(null);

  function preview(next: Layout) {
    setState((current) => ({ ...current, draft: next }));
  }

  function cancel() {
    setState((current) =>
      sameLayout(current.draft, current.saved) && !current.saveFailed
        ? current
        : { ...current, draft: current.saved, saveFailed: false },
    );
  }

  function collapse() {
    cancel();
  }

  function closeSettings() {
    const details = detailsRef.current;
    if (!details?.open) return;
    details.open = false;
    summaryRef.current?.focus();
  }

  function persist(layout: Layout, draftAfter: Layout): boolean {
    if (writeLayout(layout)) {
      setState({ saved: layout, draft: draftAfter, loadFailed: false, saveFailed: false });
      return true;
    }
    setState((current) => ({ ...current, saveFailed: true }));
    return false;
  }

  function apply() {
    failedWrite.current = "apply";
    if (persist(draft, draft)) closeSettings();
  }

  function revealHistory() {
    failedWrite.current = "reveal";
    const next: Layout = { swapped: saved.swapped, showHistory: true };
    persist(next, { swapped: draft.swapped, showHistory: true });
  }

  function cancelSettings() {
    cancel();
    closeSettings();
  }

  function retry() {
    if (state.saveFailed) {
      if (failedWrite.current === "reveal") revealHistory();
      else apply();
      return;
    }
    const next = readLayout();
    setState({ saved: next.layout, draft: next.layout, loadFailed: next.failed, saveFailed: false });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDetailsElement>) {
    if (event.key !== "Escape" || !event.currentTarget.open) return;
    event.preventDefault();
    cancel();
    closeSettings();
  }

  const errorMessage = state.saveFailed ? text.failed : state.loadFailed ? text.loadFailed : null;

  return (
    <>
      {showTools ? (
        <div className="rete-layout-tools">
          <details
            className="rete-layout-settings"
            ref={detailsRef}
            onToggle={(event: SyntheticEvent<HTMLDetailsElement>) => {
              if (!event.currentTarget.open) collapse();
            }}
            onKeyDown={handleKeyDown}
          >
            <summary ref={summaryRef}>{text.settings}</summary>
            <div className="rete-layout-panel" role="group" aria-label={text.settings}>
              {canSwap ? (
                <label>
                  <input
                    type="checkbox"
                    checked={draft.swapped}
                    onChange={(event) => preview({ ...draft, swapped: event.target.checked })}
                  />
                  <span>{text.swap}</span>
                </label>
              ) : null}
              {hasHistory ? (
                <label>
                  <input
                    type="checkbox"
                    checked={draft.showHistory}
                    onChange={(event) => preview({ ...draft, showHistory: event.target.checked })}
                  />
                  <span>{text.history}</span>
                </label>
              ) : null}
              <div className="rete-layout-actions">
                <button type="button" onClick={() => preview(DEFAULTS)}>{text.reset}</button>
                <button type="button" onClick={cancelSettings} disabled={!hasPendingWork}>{text.cancel}</button>
                <button type="button" onClick={apply} disabled={!hasPendingWork}>{text.apply}</button>
              </div>
              {dirty ? <span className="rete-layout-hint">{text.preview}</span> : null}
            </div>
          </details>
          {errorMessage !== null ? (
            <span className="rete-layout-error">
              <span className="rete-layout-status" role="status">{errorMessage}</span>
              <button type="button" className="rete-layout-retry" onClick={retry}>{text.retry}</button>
            </span>
          ) : null}
        </div>
      ) : null}
      <div className={`rete-main-grid${hasHost ? "" : " single"}${canSwap && draft.swapped ? " swapped" : ""}`}>
        {hasHost ? <div className="rete-col rete-col-host" key="host">{host}</div> : null}
        {hasConnect ? <div className="rete-col rete-col-connect" key="connect">{connect}</div> : null}
      </div>
      <section className="rete-home-section" id="rete-groups" aria-labelledby="rete-groups-heading" tabIndex={-1}>
        <h2 className="rete-home-section-title" id="rete-groups-heading">{text.groups}</h2>
        {groups ?? <p className="rete-home-section-empty">{text.groupsEmpty}</p>}
      </section>
      <section className="rete-home-section" id="rete-recent" aria-labelledby="rete-recent-heading" tabIndex={-1}>
        <h2 className="rete-home-section-title" id="rete-recent-heading">{text.recent}</h2>
        {!hasHistory ? (
          <p className="rete-home-section-empty">{text.recentOff}</p>
        ) : draft.showHistory ? (
          <div className="rete-history" key="history">{history}</div>
        ) : (
          <div className="rete-recent-hidden">
            <p className="rete-home-section-empty">{text.recentHidden}</p>
            <button type="button" className="rete-layout-reveal" onClick={revealHistory}>{text.revealRecent}</button>
          </div>
        )}
      </section>
    </>
  );
}
