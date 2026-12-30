import { useState, type ReactNode } from "react";
import "./homeWidgets.css";

type Lang = "ko" | "en";
type Layout = { swapped: boolean; showHistory: boolean };
type View = { layout: Layout; failed: boolean };
type Props = { host: ReactNode; connect: ReactNode; history: ReactNode; lang: Lang };

const KEY = "rete.home-layout.v1";
const VERSION = 1;
const DEFAULTS: Layout = { swapped: false, showHistory: true };
const TEXT = {
  ko: {
    settings: "레이아웃 설정", swap: "호스트와 연결 영역 바꾸기", history: "기록 표시",
    reset: "초기화", failed: "레이아웃이 저장되지 않음",
  },
  en: {
    settings: "Layout settings", swap: "Swap host and connect", history: "Show history",
    reset: "Reset", failed: "Layout not saved",
  },
} as const;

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

export function HomeWidgets({ host, connect, history, lang }: Props) {
  const [view, setView] = useState<View>(readLayout);
  const text = TEXT[lang];
  const hasHost = host != null;
  const hasConnect = connect != null;
  const hasHistory = history != null;
  const canSwap = hasHost && hasConnect;
  const showTools = canSwap || hasHistory;
  const { layout, failed } = view;

  function update(next: Layout) {
    setView({ layout: next, failed: !writeLayout(next) });
  }

  return (
    <>
      {showTools ? (
        <div className="rete-layout-tools">
          <details className="rete-layout-settings">
            <summary>{text.settings}</summary>
            <div className="rete-layout-panel" role="group" aria-label={text.settings}>
              {canSwap ? (
                <label>
                  <input
                    type="checkbox"
                    checked={layout.swapped}
                    onChange={(event) => update({ ...layout, swapped: event.target.checked })}
                  />
                  <span>{text.swap}</span>
                </label>
              ) : null}
              {hasHistory ? (
                <label>
                  <input
                    type="checkbox"
                    checked={layout.showHistory}
                    onChange={(event) => update({ ...layout, showHistory: event.target.checked })}
                  />
                  <span>{text.history}</span>
                </label>
              ) : null}
              <button type="button" onClick={() => update(DEFAULTS)}>{text.reset}</button>
            </div>
          </details>
          {failed ? <span className="rete-layout-status" role="status">{text.failed}</span> : null}
        </div>
      ) : null}
      <div className={`rete-main-grid${hasHost ? "" : " single"}${canSwap && layout.swapped ? " swapped" : ""}`}>
        {hasHost ? <div className="rete-col rete-col-host" key="host">{host}</div> : null}
        {hasConnect ? <div className="rete-col rete-col-connect" key="connect">{connect}</div> : null}
      </div>
      {hasHistory ? (
        <div className="rete-history" hidden={!layout.showHistory} key="history">{history}</div>
      ) : null}
    </>
  );
}
