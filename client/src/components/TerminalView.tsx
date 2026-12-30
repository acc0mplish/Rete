// 远程终端的标签页（见 lib/terminal.ts）：上面一条工具栏（连的是哪台、延迟、字号、全屏、断开），下面是终端。
// 工具栏、连接中 / 断开时盖在上面的卡片和桌面会话（SessionView）一样。
import { lazy, Suspense, useEffect, useLayoutEffect, useRef } from "react";
import "@xterm/xterm/css/xterm.css";
import { closeTab, fmtCode, toggleFullscreen } from "../lib/actions";
import { t, useT } from "../lib/i18n";
import { pageFullscreen } from "../lib/keyboard-lock";
import { sessionStateText } from "../lib/messages";
import { OS } from "../lib/platform";
import type { SessionPowerOwner } from "../lib/session-power-owner";
import type { SessionPowerBinding } from "../lib/session-power-binding";
import { store, useSession, useSessionTitle, useStore } from "../lib/store";
import { FONT_SIZES, termErrorText, type TerminalSession } from "../lib/terminal";
import { IconInfo, IconPlus, IconPower, IconRefresh, IconTerminal, IconTrash, IconWarn } from "./Icons";
import { FullscreenControls, SessionToolbar } from "./SessionToolbar";
import { SessionOverlay } from "./SessionOverlay";
import { TerminalComparison } from "./TerminalComparison";

const redesign = import.meta.env.VITE_RETE_REDESIGN === "1";
const TerminalDraft = import.meta.env.VITE_RETE_LOCAL_SNIPPETS === "1"
  ? lazy(() => import("./ChatComposer").then(({ TerminalDraft }) => ({ default: TerminalDraft })))
  : null;

const TAB_COPY = {
  ko: { label: "터미널 세션 전환", short: "세션", tab: "터미널" },
  en: { label: "Switch terminal session", short: "Sessions", tab: "Terminal" },
} as const;
type TabCopy = (typeof TAB_COPY)[keyof typeof TAB_COPY];
function tabCopy(): TabCopy {
  let lang = "";
  try {
    lang = globalThis.document?.documentElement?.lang || globalThis.navigator?.language || "";
  } catch {
    lang = "";
  }
  return lang.toLowerCase().startsWith("ko") ? TAB_COPY.ko : TAB_COPY.en;
}

function TerminalTabButton({ s, active, copy }: { s: TerminalSession; active: boolean; copy: TabCopy }) {
  const title = useSessionTitle(s);
  return (
    <button
      type="button"
      className={`term-tab${active ? " active" : ""}`}
      aria-label={`${copy.tab} ${title}`}
      aria-pressed={active}
      title={title}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        if (!active) store.setView(s.id);
        s.focus();
      }}
    >
      {s.number !== null ? `#${s.number}` : title}
    </button>
  );
}

function TerminalTabs({ current }: { current: TerminalSession }) {
  const sessions = useStore((st) => st.sessions);
  const parkedTabs = useStore((st) => st.parkedTabs);
  const tabs = sessions.filter((x): x is TerminalSession => x.kind === "terminal" && !parkedTabs.includes(x));
  if (tabs.length < 2) return null;
  const copy = tabCopy();
  return (
    <div
      className="term-tabs"
      role="group"
      aria-label={copy.label}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
      onKeyPress={(e) => e.stopPropagation()}
    >
      <span className="term-tabs-label" aria-hidden="true">{copy.short}</span>
      {tabs.map((tab) => (
        <TerminalTabButton key={tab.id} s={tab} active={tab.id === current.id} copy={copy} />
      ))}
    </div>
  );
}

/** 把终端挂到当前位置（同一时刻只会挂在一个地方） */
function TermHost({ s }: { s: TerminalSession }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current!;
    s.attach(host);
    const unbind = pageFullscreen(host.ownerDocument).bind(host, "fullscreen");
    return () => { unbind(); s.detach(); };
  }, [s]);
  return <div ref={ref} className="term-stage-host" inert={s.termState === "choosing"} />;
}

export function TerminalView({ s, powerBinding, powerOwner }: {
  s: TerminalSession;
  powerBinding?: SessionPowerBinding | null;
  powerOwner?: SessionPowerOwner;
}) {
  useT();
  useSession(s);
  const immersive = useStore((st) => st.immersive);
  const title = useSessionTitle(s);

  // 程序退出了、开不了终端：卡片里的按钮拿走了键盘，回来时还给终端
  const termDone = s.assignmentDenied || s.state === "live" && (s.termState === "exited" || s.termState === "failed");
  useEffect(() => {
    if (s.state === "live" && s.termState === "open") s.focus();
  }, [s, s.state, s.termState]);

  const fontIndex = FONT_SIZES.indexOf(s.fontSize as (typeof FONT_SIZES)[number]);
  const rtt = s.rttMs != null ? Math.round(s.rttMs) : null;
  const rttClass = rtt == null ? "" : rtt < 60 ? "good" : rtt < 150 ? "ok" : "bad";
  const live = s.state === "live";
  const number = s.number;
  const previousOwner = useRef<SessionPowerOwner | undefined>(undefined);
  const previousBinding = useRef<SessionPowerBinding | undefined>(undefined);
  useLayoutEffect(() => {
    const direct = !powerOwner && powerBinding?.controllerFor(s) ? powerBinding : undefined;
    if (previousOwner.current !== powerOwner) void previousOwner.current?.end();
    if (previousBinding.current !== direct) void previousBinding.current?.end();
    previousOwner.current = powerOwner;
    previousBinding.current = direct;
    powerOwner?.watch(s);
    if (s.state !== "live") void direct?.end();
    return () => { void direct?.controllerFor(s)?.cancel(); };
  }, [s.state, powerBinding, powerOwner, s]);

  const fullscreen = async () => {
    await toggleFullscreen();
    s.focus();
  };

  return (
    <div className={`session-view terminal-view ${immersive ? "immersive" : ""}`}>
      <SessionToolbar fullscreen={immersive}
        sessionPower={live && powerOwner ? { session: s, owner: powerOwner } : undefined}
        powerOwner={live && !powerOwner ? { session: s, binding: powerBinding } : undefined}>
        <div className="addr">
          <div className="addr-title">
            <span className={`dot ${s.state}`} />
            <IconTerminal size={15} className="addr-kind" />
            <h1 className="host" title={title}>{title}</h1>
          </div>
          <span
            className="addr-code"
            title={s.safety ? `${t("session.safety", { code: s.safety })} · ${t("session.safetyHint")}` : undefined}
          >
            {fmtCode(s.code)}
          </span>
          <div className="addr-stats">
            {live ? (
              <span className={`rtt ${rttClass}`}>{rtt != null ? `${rtt} ms` : "— ms"}</span>
            ) : (
              <span className="muted">{sessionStateText(s)}</span>
            )}
          </div>
        </div>
        <div className="tb-right">
          {redesign && !immersive && <TerminalTabs current={s} />}
          <span className="tb-btn icon help" title={t(OS === "mac" ? "terminal.helpMac" : "terminal.help")}>
            <IconInfo size={17} />
          </span>
          <button
            className="tb-btn icon font-btn"
            title={t("terminal.fontSmaller")}
            aria-label={t("terminal.fontSmaller")}
            disabled={fontIndex <= 0}
            onClick={() => {
              s.setFontSize(FONT_SIZES[Math.max(0, fontIndex - 1)]);
              s.focus();
            }}
          >
            A<sup>−</sup>
          </button>
          <button
            className="tb-btn icon font-btn"
            title={t("terminal.fontLarger")}
            aria-label={t("terminal.fontLarger")}
            disabled={fontIndex >= FONT_SIZES.length - 1}
            onClick={() => {
              s.setFontSize(FONT_SIZES[Math.min(FONT_SIZES.length - 1, fontIndex + 1)]);
              s.focus();
            }}
          >
            A<sup>+</sup>
          </button>
          <FullscreenControls fullscreen={immersive} target={s} onToggle={fullscreen} />
          <span className="tb-sep" />
          {live && s.termState === "open" && number !== null && (
            <button className="tb-btn icon danger" title={t("confirm.endTerminal.ok")} aria-label={t("confirm.endTerminal.ok")}
              onClick={() => store.setConfirm({ kind: "endTerminal", n: number, session: s })}>
              <IconTrash size={17} />
            </button>
          )}
          <button className="tb-btn icon" title={t("terminal.disconnect")} aria-label={t("terminal.disconnect")} onClick={() => closeTab(s.id)}>
            <IconPower size={17} />
          </button>
        </div>
      </SessionToolbar>

      {TerminalDraft && live && s.termState === "open" && (
        <Suspense fallback={null}>
          <TerminalDraft key={`${s.id}:${s.sid}:${number}`} session={s} />
        </Suspense>
      )}

      <div className="stage term-stage">
        <TermHost s={s} />
        {redesign && !immersive && live && s.termState === "open" && <TerminalComparison current={s} />}

        {live && s.termState === "choosing" && (
          <div className="stage-overlay">
            <div className="overlay-card">
              <IconTerminal size={28} />
              <h2 className="overlay-title">{t("terminal.choose")}</h2>
              <div className="term-choices">
                {s.choices.map((item, i) => (
                  <button className="ghost-btn small" key={item.number} autoFocus={i === 0} onClick={() => s.choose(item)}>
                    {t("terminal.label")} #{item.number}
                  </button>
                ))}
              </div>
              <button className="primary-btn small" onClick={() => s.choose()}>
                <IconPlus size={16} />{t("terminal.new")}
              </button>
            </div>
          </div>
        )}

        {live && s.termState === "opening" && (
          <div className="term-banner">
            <span className="spinner tiny" />
            <span>{t("terminal.opening")}</span>
          </div>
        )}

        {termDone && (
          <div className="stage-overlay">
            <div className="overlay-card">
              {s.termState === "failed" ? <IconWarn size={28} /> : <IconTerminal size={28} />}
              <div className="overlay-title">
                {s.termState === "failed"
                  ? t("terminal.failed")
                  : t("terminal.exited", s.exitCode !== null ? { code: s.exitCode } : {})}
              </div>
              {s.termState === "failed" && s.termError && <div className="muted">{termErrorText(s.termError)}</div>}
              <div className="overlay-actions">
                {!s.assignmentDenied && <button className="primary-btn small" autoFocus onClick={() => s.restart()}>
                  <IconRefresh size={16} />
                  {t("terminal.restart")}
                </button>}
                <button className="ghost-btn" onClick={() => closeTab(s.id)}>
                  {t("session.close")}
                </button>
              </div>
            </div>
          </div>
        )}

        {!live && !s.assignmentDenied && <SessionOverlay key={s.state} s={s} />}
      </div>
    </div>
  );
}
