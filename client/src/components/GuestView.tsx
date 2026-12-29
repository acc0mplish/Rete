import * as React from "react";
import { flushSync } from "react-dom";
import { GUEST_VIEW_ORIGIN, requestGuestView } from "../lib/guest-view.ts";
import { watchGuestView } from "../lib/guest-view-liveness.ts";
import type { GuestFrame } from "../lib/guest-view.ts";
import { roomGatesAllow } from "../lib/room-gates.ts";
import type { RoomGates } from "../lib/room-gates.ts";
import "./management/klic.css";
import "./guestView.css";
import { GuestActionControls } from "./GuestActionControls.tsx";

const copy = {
  en: {
    title: "Web guest", limits: "View only. Input, devices and terminal are unavailable.",
    join: "Join as web guest", refresh: "Refresh view", leave: "Leave room",
    denied: "Guest view unavailable", frame: "Synthetic frame", left: "Guest left",
  },
  ko: {
    title: "웹 게스트", limits: "보기 전용입니다. 입력, 장치, 터미널은 사용할 수 없습니다.",
    join: "웹 게스트로 참여", refresh: "화면 새로고침", leave: "룸 나가기",
    denied: "게스트 화면을 볼 수 없습니다", frame: "합성 프레임", left: "룸에서 나갔습니다",
  },
} as const;

type ViewState = {
  phase: "ready" | "joining" | "viewing" | "leaving" | "left" | "denied";
  frame?: GuestFrame;
};

export function GuestView({ gates, language }: { gates: RoomGates; language: keyof typeof copy }) {
  const labels = copy[language];
  const title = React.useId();
  const [invitation] = React.useState(() =>
    Number(document.querySelector('meta[name="guest-revision"]')?.getAttribute("content")));
  const [actions] = React.useState(() =>
    document.querySelector('meta[name="guest-actions"]')?.getAttribute("content") === "synthetic");
  const [pointer, setPointer] = React.useState(false);
  const [state, setState] = React.useState<ViewState>({ phase: "ready" });
  const active = React.useRef<AbortController | null>(null);
  const observer = React.useRef<ReturnType<typeof watchGuestView> | null>(null);
  const sequence = React.useRef(0);
  const allowed = globalThis.location?.origin === GUEST_VIEW_ORIGIN &&
    globalThis.location.pathname === "/guest" && !globalThis.location.search &&
    !globalThis.location.hash && roomGatesAllow(gates);

  function cancel() {
    observer.current?.stop();
    observer.current = null;
    active.current?.abort();
    active.current = null;
    sequence.current = 0;
    setPointer(false);
  }
  function discard() {
    cancel();
    setState({ phase: "denied" });
  }

  React.useLayoutEffect(() => {
    function onPageHide() {
      const revision = observer.current?.revision;
      flushSync(discard);
      if (revision !== undefined) {
        const broker = window as Window & { reteGuestDisconnect?: (revision: number) => Promise<unknown> };
        void broker.reteGuestDisconnect?.(revision).catch(() => {});
      }
    }
    function invalidate(event: Event) {
      if (observer.current && (event as CustomEvent).detail === observer.current.revision) flushSync(discard);
    }
    window.addEventListener("rete-guest-invalidated", invalidate);
    if (!allowed) discard();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("rete-guest-invalidated", invalidate);
      window.removeEventListener("pagehide", onPageHide);
      cancel();
    };
  }, [allowed]);

  async function perform(action: "join" | "frame" | "leave") {
    if (!allowed || (active.current && action !== "leave")) return;
    const revision = action === "join" ? invitation : observer.current?.revision;
    if (!revision) return discard();
    if (action === "leave") cancel();
    const operation = new AbortController();
    active.current = operation;
    const { signal } = operation;
    setPointer(false);
    setState({ phase: action === "join" ? "joining" : action === "leave" ? "leaving" : "viewing" });

    let result = await requestGuestView(action, signal, revision);
    if (signal.aborted) return;
    if (result.status === "joined" && result.revision) {
      observer.current = watchGuestView(result.revision, () => flushSync(discard));
      result = await requestGuestView("frame", signal, result.revision);
    }
    if (signal.aborted) return;
    const current = observer.current;
    if (current && result.status === "frame" && result.revision === current.revision &&
        result.sequence === sequence.current + 1 && await current.present(result.sequence)) {
      if (signal.aborted || observer.current !== current) return;
      active.current = null;
      sequence.current = result.sequence;
      const frame = result;
      flushSync(() => setState({ phase: "viewing", frame }));
    } else if (!signal.aborted) {
      cancel();
      setState({ phase: result.status === "left" ? "left" : "denied" });
    }
  }

  const frame = allowed ? state.frame : undefined;
  return (
    <section className="rete-ms guest-view" lang={language} aria-labelledby={title}>
      <h1 id={title}>{labels.title}</h1>
      {!actions && <p>{labels.limits}</p>}
      {allowed && (state.phase === "ready" || state.phase === "joining") &&
        <button type="button" data-testid="guest-join" disabled={state.phase === "joining"}
          onClick={() => void perform("join")}>{labels.join}</button>}
      {frame && <svg role="img" aria-label={labels.frame} data-testid="guest-view"
        data-sequence={frame.sequence} viewBox="0 0 6 4">
        <rect x={frame.column} y={frame.row} width="1" height="1" />
        {actions && pointer && <circle className="guest-synthetic-pointer" data-testid="guest-synthetic-pointer"
          cx={frame.column + 0.5} cy={frame.row + 0.5} r="0.18" />}
      </svg>}
      {actions && frame && <GuestActionControls key={frame.sequence} frame={frame}
        language={language} setPointer={setPointer} />}
      {allowed && state.phase === "viewing" && <div className="guest-view-actions">
        <button type="button" data-testid="guest-refresh" disabled={!frame}
          onClick={() => void perform("frame")}>{labels.refresh}</button>
        <button type="button" data-testid="guest-leave"
          onClick={() => void perform("leave")}>{labels.leave}</button>
      </div>}
      {(!allowed || state.phase === "denied") &&
        <p role="status" data-testid="guest-denied">{labels.denied}</p>}
      {allowed && state.phase === "left" && <p role="status">{labels.left}</p>}
    </section>
  );
}
