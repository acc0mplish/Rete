import { useEffect, useId, useRef, useState } from "react";
import { useLang } from "../lib/i18n";
import type { WindowsLocalReadiness } from "../lib/windowsLocalReadiness";
import { windowsLocalReadinessCopy, type ReadinessCopy } from "./windowsLocalReadinessCopy";
import "./windowsLocalReadiness.css";

const FRESHNESS_MS = 45_000;
const fields = ["install", "service", "tray", "console", "agent"] as const;
type Request = { wallDeadline: number; monotonicDeadline: number; pending: boolean };
type State =
  | { kind: "idle" | "error" | "expired" }
  | { kind: "pending"; request: Request }
  | { kind: "ready"; request: Request; result: WindowsLocalReadiness };

function remaining(request: Request) {
  return Math.min(request.wallDeadline - Date.now(), request.monotonicDeadline - performance.now());
}

function ReadinessField<K extends keyof WindowsLocalReadiness>({ field, result, copy }: {
  field: K;
  result: WindowsLocalReadiness;
  copy: ReadinessCopy;
}) {
  const value = result[field];
  const { label, values } = copy.fields[field];
  return (
    <div data-testid={`windows-readiness-${field}`} data-value={value}>
      <dt className="row-title">{label}</dt>
      <dd className="row-desc">{values[value]}</dd>
    </div>
  );
}

export function WindowsLocalReadinessPanel({ check }: {
  check: () => Promise<WindowsLocalReadiness | null>;
}) {
  const copy = windowsLocalReadinessCopy[useLang()];
  const titleId = useId();
  const active = useRef<Request | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });
  const request = "request" in state ? state.request : null;

  useEffect(() => () => { active.current = null; }, []);

  useEffect(() => {
    if (!request) return;
    let timer: number;
    function refresh() {
      window.clearTimeout(timer);
      if (!request || active.current !== request) return;
      const timeLeft = remaining(request);
      if (timeLeft <= 0) {
        active.current = null;
        setState({ kind: "expired" });
        return;
      }
      timer = window.setTimeout(refresh, timeLeft);
    }

    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [request]);

  async function runCheck() {
    if (active.current?.pending && remaining(active.current) > 0) return;
    const next = {
      wallDeadline: Date.now() + FRESHNESS_MS,
      monotonicDeadline: performance.now() + FRESHNESS_MS,
      pending: true,
    };
    active.current = next;
    setState({ kind: "pending", request: next });

    let result: WindowsLocalReadiness | null;
    try {
      result = await check();
    } catch {
      result = null;
    }
    if (active.current !== next) return;
    next.pending = false;
    if (remaining(next) <= 0) {
      active.current = null;
      setState({ kind: "expired" });
    } else if (result) {
      setState({ kind: "ready", request: next, result });
    } else {
      active.current = null;
      setState({ kind: "error" });
    }
  }

  const expired = state.kind === "expired" || (request !== null && remaining(request) <= 0);
  const pending = state.kind === "pending" && !expired;
  return (
    <section className="group" aria-labelledby={titleId} data-testid="windows-readiness">
      <h2 className="group-title" id={titleId}>{copy.title}</h2>
      <div className="rows">
        <div className="row stack windows-readiness">
          <div className="row-desc">{copy.scope}</div>
          <button
            type="button"
            className="ghost-btn small windows-readiness-button"
            data-testid="windows-readiness-check"
            disabled={pending}
            onClick={runCheck}
          >
            {copy.action}
          </button>
          <div className="windows-readiness-status" role="status" aria-atomic="true">
            {pending && <div className="row-desc">{copy.pending}</div>}
            {expired && <div className="row-desc" data-testid="windows-readiness-expired">{copy.expired}</div>}
            {state.kind === "error" && (
              <div className="row-desc" data-testid="windows-readiness-error">{copy.error}</div>
            )}
            {state.kind === "ready" && !expired && (
              <dl className="windows-readiness-results">
                {fields.map((field) => (
                  <ReadinessField key={field} field={field} result={state.result} copy={copy} />
                ))}
              </dl>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
