import { lazy, Suspense, useId, useState } from "react";
import { closeTab, fmtCode } from "../lib/actions";
import { useLang, useT, type Lang } from "../lib/i18n";
import { sessionStateText } from "../lib/messages";
import type { RemoteSession } from "../lib/session";
import { isDesktop, store, useSession, useSessionTitle, useStore } from "../lib/store";
import { useLocalToolEnabled } from "../modules/local-tools";
import { IconClose, IconPlus } from "./Icons";
import { CanvasHost } from "./SessionView";
import "./gridLayout.css";

const WorkspaceLayout = import.meta.env.VITE_RETE_WORKSPACE_LAYOUT === "1"
  ? lazy(() => import("./WorkspaceLayout"))
  : null;
const redesign = import.meta.env.VITE_RETE_REDESIGN === "1";
const gridCopy: Record<Lang, { columns: string; auto: string }> = {
  en: { columns: "Columns", auto: "Auto" },
  ko: { columns: "열 수", auto: "자동" },
};
type ColumnChoice = "auto" | "1" | "2" | "4";

/** Live previews of unparked desktop sessions. Click a preview to take control. */
export function GridView() {
  const t = useT();
  const lang = useLang();
  const columnsId = useId();
  const [columnChoice, setColumnChoice] = useState<ColumnChoice>("auto");
  const workspaceEnabled = useLocalToolEnabled("ui.workspace");
  const all = useStore((s) => s.sessions);
  const parked = new Set(useStore((s) => s.parkedTabs));
  const sessions = all.filter((s): s is RemoteSession => isDesktop(s) && !parked.has(s));
  const n = sessions.length;
  const total = n + 1;
  const cols = total <= 1 ? 1 : total <= 4 ? 2 : total <= 9 ? 3 : 4;
  const workspaceActive = Boolean(WorkspaceLayout && workspaceEnabled);
  const showColumns = redesign && !workspaceActive;
  const gridColumns = columnChoice === "auto" ? cols : Number(columnChoice);
  function renderGrid(columns: number, order?: readonly number[]) {
    const orderedSessions = order?.map((slot) => sessions[slot - 1]!) ?? sessions;
    return (
      <div className="grid" style={{ "--cols": columns } as React.CSSProperties}>
        {orderedSessions.map((s) => (
          <Tile key={s.id} s={s} />
        ))}
        <button type="button" className="tile add" onClick={store.goHome}>
          <IconPlus size={26} />
          <span>{t("grid.add")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="grid-view" data-grid-columns={showColumns ? "" : undefined}>
      <h1 className="grid-head muted small">{t("grid.summary", { n })}</h1>
      {showColumns && (
        <div className="grid-columns">
          <label htmlFor={columnsId}>{gridCopy[lang].columns}</label>
          <select
            id={columnsId}
            value={columnChoice}
            onChange={(event) => setColumnChoice(event.target.value as ColumnChoice)}
          >
            <option value="auto">{gridCopy[lang].auto}</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="4">4</option>
          </select>
        </div>
      )}
      {WorkspaceLayout && workspaceEnabled ? (
        <Suspense fallback={renderGrid(cols)}>
          <WorkspaceLayout tabCount={n} defaultColumns={cols} renderGrid={renderGrid} />
        </Suspense>
      ) : renderGrid(gridColumns)}
    </div>
  );
}

export function Tile({ s }: { s: RemoteSession }) {
  const t = useT();
  useSession(s);
  const name = useSessionTitle(s);
  const relay = useStore((st) => st.servers.length > 1 && (st.servers.find((r) => r.server === s.server)?.name || s.server));
  return (
    <article className={`tile ${s.state}`}>
      <div className="tile-screen">
        {s.application && (!s.appWindow || s.isPopped(0)) ? (
          <div className="tile-overlay">{t(s.appWindow ? "session.inWindow" : "apps.choose")}</div>
        ) : <CanvasHost s={s} interactive={false} />}
        {s.state !== "live" && (
          <div className="tile-overlay">
            {s.state === "closed" || s.state === "waiting" ? (
              <span>{sessionStateText(s)}</span>
            ) : (
              <span className="spinner" />
            )}
          </div>
        )}
      </div>
      <div className="tile-bar">
        <span className={`dot ${s.state}`} aria-hidden="true" />
        <span className="tile-name">{s.appWindow?.title ?? name}</span>
        {relay && <span className="muted small ellipsis relay-name">{relay}</span>}
        {s.viewOnly && <span className="badge">{t("connect.viewOnly")}</span>}
        {s.extension && <span className="badge">{t("connect.extension")}</span>}
        <span className="muted small tile-stats">{s.state === "live" ? sessionStateText(s) : fmtCode(s.code)}</span>
      </div>
      <button
        type="button"
        className="tile-open"
        aria-label={`${t("grid.open")} ${name} ${fmtCode(s.code)}${relay ? ` · ${s.server}` : ""}`}
        title={relay ? `${t("grid.open")} · ${s.server}` : t("grid.open")}
        onClick={() => store.setView(s.id)}
      />
      <button
        type="button"
        className="icon-btn subtle tile-close"
        title={t("common.disconnect")}
        aria-label={`${t("common.disconnect")} ${name}`}
        onClick={() => closeTab(s.id)}
      >
        <IconClose size={14} />
      </button>
    </article>
  );
}
