import * as React from "react";
import { flushSync } from "react-dom";
import { GuestSurfaceGrade } from "./GuestSurfaceGrade.tsx";
import { requestGuestAction } from "../lib/guest-view-actions.ts";
import type { GuestReceipt } from "../lib/guest-actions.ts";
import type { GuestFrame } from "../lib/guest-view.ts";

const labels = { en: "Show synthetic pointer", ko: "합성 포인터 표시" };

export function GuestActionControls({ frame, language, setPointer }: {
  frame: GuestFrame;
  language: keyof typeof labels;
  setPointer: (visible: boolean) => void;
}) {
  const [receipt, setReceipt] = React.useState<GuestReceipt>();
  const [ready, setReady] = React.useState(false);
  const operation = React.useRef<AbortController | null>(null);
  const executing = React.useRef(false);

  React.useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    function invalidate() {
      operation.current?.abort();
      operation.current = null;
      executing.current = false;
      setReady(false);
      setReceipt(undefined);
      setPointer(false);
    }

    async function poll() {
      if (stopped) return;
      if (!operation.current) {
        const controller = new AbortController();
        operation.current = controller;
        const deadline = performance.now() + 500;
        const timeout = setTimeout(() => controller.abort(), 500);
        const result = await requestGuestAction("status", frame, controller.signal);
        clearTimeout(timeout);
        if (operation.current === controller) {
          operation.current = null;
          const live = !controller.signal.aborted && performance.now() < deadline;
          setReady(live && result?.decision === "allow");
          if (!live || result?.decision !== "allow") {
            setPointer(false);
            setReceipt(live ? result : undefined);
          }
        }
      }
      if (!stopped) timer = setTimeout(poll, 150);
    }
    function changed(event: Event) {
      if ((event as CustomEvent).detail === frame.revision) flushSync(invalidate);
    }
    window.addEventListener("rete-guest-action-changed", changed);
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      operation.current?.abort();
      operation.current = null;
      window.removeEventListener("rete-guest-action-changed", changed);
    };
  }, [frame, setPointer]);

  async function show() {
    if (!ready || executing.current) return;
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    executing.current = true;
    setPointer(false);
    const deadline = performance.now() + 500;
    const timeout = setTimeout(() => controller.abort(), 500);
    const result = await requestGuestAction("basic-indicator", frame, controller.signal);
    const current = result?.decision === "allow"
      ? await requestGuestAction("status", frame, controller.signal) : undefined;
    clearTimeout(timeout);
    if (operation.current !== controller) return;
    operation.current = null;
    executing.current = false;
    flushSync(() => {
      const approved = !controller.signal.aborted && performance.now() < deadline
        && current?.decision === "allow";
      setReady(approved);
      setReceipt(approved ? result : current?.decision === "deny" ? current : undefined);
      setPointer(approved);
    });
  }

  return <>
    <GuestSurfaceGrade language={language} receipt={receipt} />
    {ready && <button type="button" data-testid="guest-basic-indicator"
      onClick={() => void show()}>{labels[language]}</button>}
  </>;
}
