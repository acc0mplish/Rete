import { useEffect, useLayoutEffect, useState, type CSSProperties } from "react";
import { isDesktop, store, useSessionTitle, useStore } from "../lib/store";
import type { RemoteSession } from "../lib/session";
import type { TerminalSession } from "../lib/terminal";
import { Tile } from "./GridView";
import "./splitWorkspace.css";

const LAYOUTS = [1, 2, 4] as const;
type Layout = (typeof LAYOUTS)[number];
type Mode = "desktop" | "terminal";
type SlotId = string | null;

const COPY = {
  ko: {
    desktopTitle: "분할 데스크탑",
    terminalTitle: "원격 CLI",
    layoutGroup: "분할 레이아웃",
    layout: (n: number) => `${n}분할`,
    pane: (n: number) => `분할 ${n}`,
    selectPane: (n: number) => `분할 ${n} 세션 선택`,
    selectPlaceholder: "세션 선택",
    selectDevices: "기기 선택",
    openInteractive: "대화형으로 열기",
    output: "터미널 출력",
  },
  en: {
    desktopTitle: "Split desktops",
    terminalTitle: "Remote CLI",
    layoutGroup: "Split layout",
    layout: (n: number) => `${n} ${n === 1 ? "pane" : "panes"}`,
    pane: (n: number) => `Pane ${n}`,
    selectPane: (n: number) => `Select session for pane ${n}`,
    selectPlaceholder: "Select session",
    selectDevices: "Select devices",
    openInteractive: "Open interactive",
    output: "Terminal output",
  },
} as const;

function normalizeSlots(slots: readonly SlotId[], count: number, validIds: ReadonlySet<string>): SlotId[] {
  const used = new Set<string>();
  const next: SlotId[] = [];
  for (let i = 0; i < count; i++) {
    const id = slots[i] ?? null;
    if (id && validIds.has(id) && !used.has(id)) {
      used.add(id);
      next.push(id);
    } else {
      next.push(null);
    }
  }
  return next;
}

function terminalLabel(s: TerminalSession): string {
  if (s.number === null) return s.hostName || s.id;
  return s.hostName ? `${s.hostName} #${s.number}` : `#${s.number}`;
}

function DesktopOption({ s }: { s: RemoteSession }) {
  const name = useSessionTitle(s);
  return <option value={s.id}>{name || s.appWindow?.title || s.id}</option>;
}

function TerminalPreview({ session, label }: { session: TerminalSession; label: string }) {
  const [lines, setLines] = useState<readonly string[]>([]);
  useLayoutEffect(() => {
    setLines([]);
    return session.observeOutputPreview(setLines);
  }, [session]);
  return (
    <pre className="split-terminal-output" role="region" aria-label={label}>
      {lines.join("\n")}
    </pre>
  );
}

export function SplitWorkspace({
  lang,
  terminal,
  onDevices,
}: {
  lang: "ko" | "en";
  terminal: boolean;
  onDevices: () => void;
}) {
  const copy = COPY[lang];
  const mode: Mode = terminal ? "terminal" : "desktop";
  const all = useStore((st) => st.sessions);
  const parkedTabs = useStore((st) => st.parkedTabs);
  const [layoutByMode, setLayoutByMode] = useState<Record<Mode, Layout>>({ desktop: 4, terminal: 4 });
  const [slotsByMode, setSlotsByMode] = useState<Record<Mode, SlotId[]>>(() => {
    const parked = new Set(parkedTabs);
    const desktopIds = all.filter((s): s is RemoteSession => isDesktop(s) && !parked.has(s)).map((s) => s.id);
    const terminalIds = all.filter((s): s is TerminalSession => s.kind === "terminal" && !parked.has(s)).map((s) => s.id);
    return {
      desktop: normalizeSlots(desktopIds, 4, new Set(desktopIds)),
      terminal: normalizeSlots(terminalIds, 4, new Set(terminalIds)),
    };
  });

  const parked = new Set(parkedTabs);
  const desktopSessions = all.filter((s): s is RemoteSession => isDesktop(s) && !parked.has(s));
  const terminalSessions = all.filter((s): s is TerminalSession => s.kind === "terminal" && !parked.has(s));
  const options: Array<RemoteSession | TerminalSession> = terminal ? terminalSessions : desktopSessions;
  const validIds = new Set(options.map((s) => s.id));
  const optionsKey = JSON.stringify(options.map((s) => s.id));
  const layout = layoutByMode[mode];
  const slots = normalizeSlots(slotsByMode[mode], layout, validIds);

  // Drop selections whose session disappeared, was parked, or was duplicated.
  useEffect(() => {
    setSlotsByMode((prev) => {
      const current = prev[mode];
      const next = normalizeSlots(current, layout, validIds);
      if (next.length === current.length && next.every((id, i) => id === current[i])) return prev;
      return { ...prev, [mode]: next };
    });
    // validIds is derived from optionsKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, layout, optionsKey]);

  function chooseLayout(next: Layout) {
    setLayoutByMode((prev) => ({ ...prev, [mode]: next }));
    setSlotsByMode((prev) => {
      const current = prev[mode];
      const resized: SlotId[] = [];
      for (let i = 0; i < next; i++) resized.push(current[i] ?? null);
      return { ...prev, [mode]: resized };
    });
  }

  function chooseSession(slot: number, value: string) {
    setSlotsByMode((prev) => {
      const current = normalizeSlots(prev[mode], layout, validIds);
      const id = value && validIds.has(value) ? value : null;
      current[slot] = id;
      if (id) {
        for (let j = 0; j < current.length; j++) {
          if (j !== slot && current[j] === id) current[j] = null;
        }
      }
      return { ...prev, [mode]: current };
    });
  }

  const title = terminal ? copy.terminalTitle : copy.desktopTitle;

  return (
    <div
      className={`split-workspace ${terminal ? "is-terminal" : "is-desktop"}`}
      data-testid={terminal ? "quad-terminal-workspace" : "quad-desktop-workspace"}
      role="region"
      aria-label={title}
    >
      <header className="client-section-head">
        <h2>{title}</h2>
        <div className="client-section-actions" role="group" aria-label={copy.layoutGroup}>
          {LAYOUTS.map((n) => (
            <button
              key={n}
              type="button"
              className={`split-layout-btn${layout === n ? " is-active" : ""}`}
              data-testid={terminal ? `terminal-layout-${n}` : `desktop-split-${n}`}
              aria-pressed={layout === n}
              aria-label={copy.layout(n)}
              onClick={() => chooseLayout(n)}
            >
              {copy.layout(n)}
            </button>
          ))}
        </div>
      </header>
      <div
        className="split-panes"
        data-count={layout}
        style={{ "--split-count": layout } as CSSProperties}
      >
        {slots.map((id, index) => {
          const takenByOthers = new Set(slots.filter((other, j) => j !== index && other));
          const available = options.filter((s) => !takenByOthers.has(s.id));
          const desktopSession = terminal ? null : desktopSessions.find((s) => s.id === id) ?? null;
          const terminalSession = terminal ? terminalSessions.find((s) => s.id === id) ?? null : null;
          const selected = desktopSession ?? terminalSession;
          return (
            <section
              key={index}
              className={`split-pane${selected ? " has-session" : " is-empty"}`}
              data-slot={index + 1}
              aria-label={copy.pane(index + 1)}
            >
              <div className="split-pane-head">
                <span className="muted small">{copy.pane(index + 1)}</span>
                <select
                  aria-label={copy.selectPane(index + 1)}
                  value={id ?? ""}
                  onChange={(event) => chooseSession(index, event.target.value)}
                >
                  <option value="">{copy.selectPlaceholder}</option>
                  {available.map((s) =>
                    terminal ? (
                      <option key={s.id} value={s.id}>{terminalLabel(s as TerminalSession)}</option>
                    ) : (
                      <DesktopOption key={s.id} s={s as RemoteSession} />
                    ),
                  )}
                </select>
              </div>
              {selected ? (
                terminalSession ? (
                  <div className="split-pane-body split-terminal">
                    <TerminalPreview key={terminalSession.id} session={terminalSession} label={copy.output} />
                    <div className="split-pane-actions">
                      <button
                        type="button"
                        className="split-open-interactive"
                        title={`${copy.openInteractive} · ${terminalLabel(terminalSession)}`}
                        onClick={() => store.setView(terminalSession.id)}
                      >
                        {copy.openInteractive}
                      </button>
                    </div>
                  </div>
                ) : desktopSession ? (
                  <div className="split-pane-body">
                    <div className="grid" style={{ "--cols": 1 } as CSSProperties}>
                      <Tile s={desktopSession} />
                    </div>
                  </div>
                ) : null
              ) : (
                <div className="split-pane-empty">
                  <button type="button" className="split-select-devices" onClick={onDevices}>
                    {copy.selectDevices}
                  </button>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
