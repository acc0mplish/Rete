import { useContext, useEffect, useLayoutEffect, useState, type CSSProperties } from "react";
import { isDesktop, store, useSessionTitle, useStore, watchSplitDesktops } from "../lib/store";
import type { RemoteSession } from "../lib/session";
import type { TerminalSession } from "../lib/terminal";
import { Tile } from "./GridView";
import { SplitReturn, type SplitSnapshot } from "./SplitReturn";
import { SplitPicker } from "./SplitPicker";
import { ActiveTerminalPane } from "./ActiveTerminalPane";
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
    returnToSplit: "분할 화면으로 돌아가기",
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
    returnToSplit: "Return to split",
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

function matchingResume(resume: SplitSnapshot | null, terminal: boolean): SplitSnapshot | null {
  return resume && resume.terminal === terminal ? resume : null;
}

function resumeLayout(resume: SplitSnapshot | null): Layout {
  return resume && LAYOUTS.includes(resume.layout) ? resume.layout : 4;
}

export function SplitWorkspace({
  lang,
  terminal,
  onDevices,
  activeTerminal,
}: {
  lang: "ko" | "en";
  terminal: boolean;
  onDevices: () => void;
  activeTerminal?: TerminalSession;
}) {
  const copy = COPY[lang];
  const mode: Mode = terminal ? "terminal" : "desktop";
  const bridge = useContext(SplitReturn);
  const all = useStore((st) => st.sessions);
  const parkedTabs = useStore((st) => st.parkedTabs);
  const [layoutByMode, setLayoutByMode] = useState<Record<Mode, Layout>>(() => {
    const resume = matchingResume(bridge?.resume ?? null, terminal);
    return { desktop: 4, terminal: 4, [mode]: resume ? resumeLayout(resume) : 4 };
  });
  const [slotsByMode, setSlotsByMode] = useState<Record<Mode, SlotId[]>>(() => {
    const parked = new Set(parkedTabs);
    const desktopIds = all.filter((s): s is RemoteSession => isDesktop(s) && !parked.has(s)).map((s) => s.id);
    const terminalIds = all.filter((s): s is TerminalSession => s.kind === "terminal" && !parked.has(s)).map((s) => s.id);
    const defaults: Record<Mode, SlotId[]> = {
      desktop: normalizeSlots(desktopIds, 4, new Set(desktopIds)),
      terminal: normalizeSlots(terminalIds, 4, new Set(terminalIds)),
    };
    const resume = matchingResume(bridge?.resume ?? null, terminal);
    if (resume) {
      const ids = mode === "terminal" ? terminalIds : desktopIds;
      defaults[mode] = normalizeSlots(resume.slots, resumeLayout(resume), new Set(ids));
    }
    return defaults;
  });

  // The resumed layout only applies to this first mount; consume it so a later
  // visit to the split workspace starts from the normal defaults.
  useLayoutEffect(() => {
    if (activeTerminal || !bridge) return;
    if (bridge.resume !== null) bridge.resume = null;
    // Only consume once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const parked = new Set(parkedTabs);
  const desktopSessions = all.filter((s): s is RemoteSession => isDesktop(s) && !parked.has(s));
  const terminalSessions = all.filter((s): s is TerminalSession => s.kind === "terminal" && !parked.has(s));
  const options: Array<RemoteSession | TerminalSession> = terminal ? terminalSessions : desktopSessions;
  const validIds = new Set(options.map((s) => s.id));
  const optionsKey = JSON.stringify(options.map((s) => s.id));
  const layout = layoutByMode[mode];
  const slots = normalizeSlots(slotsByMode[mode], layout, validIds);
  const snapshot: SplitSnapshot = { terminal, layout, slots };
  const active = activeTerminal != null;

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

  // Watch desktop previews only for sessions currently shown in visible panes.
  useLayoutEffect(() => {
    if (terminal) return;
    const parkedIds = new Set(parkedTabs.map((s) => s.id));
    const visibleIds = new Set(
      slotsByMode.desktop.slice(0, layout).filter((id): id is string => id !== null && !parkedIds.has(id)),
    );
    const selected = all.filter((s): s is RemoteSession => isDesktop(s) && visibleIds.has(s.id));
    return watchSplitDesktops(selected);
  }, [all, parkedTabs, terminal, layout, slotsByMode.desktop]);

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

  function openInteractive(session: TerminalSession) {
    if (bridge && bridge.alive) {
      const previousResume = bridge.resume;
      const previousActive = bridge.active;
      bridge.resume = snapshot;
      bridge.active = session;
      store.setView(session.id);
      // store.setView can refuse (e.g. the session cannot enter the foreground);
      // if the view did not switch, put the bridge back the way it was.
      if (
        store.get().view !== session.id ||
        store.get().sessions.find((s) => s.id === session.id) !== session
      ) {
        bridge.active = previousActive;
        bridge.resume = previousResume;
      }
      return;
    }
    store.setView(session.id);
  }

  function returnToSplit() {
    if (bridge) {
      bridge.active = null;
      bridge.resume = snapshot;
    }
    store.setView("home");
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
              disabled={active}
              onClick={() => chooseLayout(n)}
            >
              {copy.layout(n)}
            </button>
          ))}
        </div>
        {active && (
          <button
            type="button"
            className="split-return-btn"
            data-testid="split-return"
            onClick={returnToSplit}
          >
            {copy.returnToSplit}
          </button>
        )}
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
          const isActivePane =
            activeTerminal != null && terminalSession != null && activeTerminal.id === terminalSession.id;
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
                  disabled={active}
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
                    {isActivePane && activeTerminal ? (
                      <ActiveTerminalPane session={activeTerminal} lang={lang} onReturn={returnToSplit} />
                    ) : (
                      <TerminalPreview key={terminalSession.id} session={terminalSession} label={copy.output} />
                    )}
                    {!active && (
                      <div className="split-pane-actions">
                        <button
                          type="button"
                          className="split-open-interactive"
                          title={`${copy.openInteractive} · ${terminalLabel(terminalSession)}`}
                          onClick={() => openInteractive(terminalSession)}
                        >
                          {copy.openInteractive}
                        </button>
                      </div>
                    )}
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
                  {!active &&
                    (bridge ? (
                      <SplitPicker
                        lang={lang}
                        snapshot={snapshot}
                        index={index}
                        onDevices={onDevices}
                      />
                    ) : (
                      <button type="button" className="split-select-devices" onClick={onDevices}>
                        {copy.selectDevices}
                      </button>
                    ))}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
