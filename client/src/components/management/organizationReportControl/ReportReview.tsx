import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  changeReport, inspectReport, type ReportObservation,
} from "../../../../management/organizationReportControl/transport.ts";
import type { ReportControl } from "../contracts.ts";
import "./reportReview.css";

type State =
  | { kind: "closed" | "inspecting" | "failed" | "missing" | "unknown" }
  | { kind: "ready" | "confirm" | "saving"; prior: ReportObservation };

const text = {
  review: "보고 상태 확인",
  conflict: "보고 상태가 변경되었습니다. 다시 확인하세요.",
  failed: "보고 상태를 확인하지 못했습니다. 다시 확인하세요.",
  missing: "기기를 볼 수 없습니다. 다시 불러오세요.",
  unknown: "보고 변경 결과를 확인하지 못했습니다. 기기를 직접 다시 불러온 뒤 진행하세요.",
  inspecting: "보고 상태를 확인하는 중입니다.",
  saving: "보고 상태를 변경하는 중입니다.",
  suspend: "보고 일시정지",
  resume: "보고 재개",
  suspended: "보고 일시정지",
  active: "보고 사용 중",
  generation: "등록 세대",
  effect: "상태 보고에만 적용됩니다. 네트워크 연결, 원격 서비스, 기기 전원은 그대로 유지됩니다.",
  confirm: { suspend: "보고 일시정지 확인", resume: "보고 재개 확인" },
  cancel: "취소",
} as const;

const englishText = {
  review: "Check reporting status",
  conflict: "Reporting status changed. Check again.",
  failed: "Could not check reporting status. Try again.",
  missing: "Cannot view the device. Reload the device.",
  unknown: "Could not confirm the reporting change result. Reload the device manually before continuing.",
  inspecting: "Checking reporting status.",
  saving: "Updating reporting status.",
  suspend: "Pause reporting",
  resume: "Resume reporting",
  suspended: "Reporting paused",
  active: "Reporting active",
  generation: "Registration generation",
  effect: "Applies only to status reporting. Network connection, remote services, and device power remain unchanged.",
  confirm: { suspend: "Confirm pause reporting", resume: "Confirm resume reporting" },
  cancel: "Cancel",
} as const;

function statusOf(error: unknown): number | undefined {
  return error && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status : undefined;
}

export function ReportReview({ control, organizationId, scopeRevision, deviceName, ko = true, onChanged, onConflict, onEnded }: {
  readonly control: ReportControl;
  readonly organizationId: string;
  readonly scopeRevision: string;
  readonly deviceName?: string;
  readonly ko?: boolean;
  readonly onChanged: () => void;
  readonly onConflict: () => void;
  readonly onEnded: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "closed" });
  const current = useRef(state);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const confirmation = useRef<HTMLDivElement>(null);
  const description = useId();
  const panel = useId();

  function publish(next: State) {
    current.current = next;
    if (mounted.current) setState(next);
  }

  function abort() {
    const controller = active.current;
    active.current = null;
    controller?.abort();
  }

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abort();
    };
  }, []);

  useLayoutEffect(() => {
    if (state.kind === "confirm") confirmation.current?.focus({ preventScroll: true });
  }, [state.kind]);

  async function run(prior?: ReportObservation) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const isActive = () => mounted.current && active.current === controller;
    publish(prior ? { kind: "saving", prior } : { kind: "inspecting" });
    try {
      const observation = prior
        ? await changeReport(prior.suspended ? "resume" : "suspend", prior, controller.signal)
        : await inspectReport({ organizationId, deviceId: control.id, scopeRevision }, controller.signal);
      if (!isActive()) return;
      if (prior) {
        publish({ kind: "closed" });
        onChanged();
      } else if (observation.suspended !== control.suspended) {
        publish({ kind: "closed" });
        onConflict();
      } else {
        publish({ kind: "ready", prior: observation });
      }
    } catch (error) {
      if (!isActive()) return;
      const status = statusOf(error);
      if (status === 401 || status === 403) {
        publish({ kind: "closed" });
        onEnded();
      } else if (status === 409) {
        publish({ kind: "closed" });
        onConflict();
      } else if (status === 404) {
        publish({ kind: "missing" });
      } else {
        publish({ kind: prior && status !== 400 ? "unknown" : "failed" });
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  const inspect = () => {
    if (current.current.kind === "closed" || current.current.kind === "failed") void run();
  };
  const select = () => {
    const review = current.current;
    if (review.kind === "ready") publish({ kind: "confirm", prior: review.prior });
  };
  const confirm = () => {
    const review = current.current;
    if (review.kind === "confirm") void run(review.prior);
  };
  const cancel = () => {
    const { kind } = current.current;
    if (kind !== "ready" && kind !== "confirm" && kind !== "inspecting") return;
    abort();
    publish({ kind: "closed" });
  };

  const copy = ko ? text : englishText;
  const prior = state.kind === "ready" || state.kind === "confirm" || state.kind === "saving"
    ? state.prior : null;
  const action = prior?.suspended ? "resume" : "suspend";
  const open = state.kind !== "closed";
  const status = state.kind === "unknown" || state.kind === "failed" || state.kind === "missing" ||
    state.kind === "inspecting" || state.kind === "saving" ? copy[state.kind] : "";
  const label = deviceName ? `${deviceName} (${control.id})` : control.id;

  return <section className="org-report-review" data-testid="report-review-panel" aria-label={ko ? "보고 제어" : "Report control"}>
    <div className="org-report-review__actions">
      <button type="button" className="org-button" data-testid="report-review" aria-expanded={open}
        aria-controls={open ? panel : undefined} onClick={inspect}
        disabled={state.kind !== "closed" && state.kind !== "failed"}>
        {copy.review}
      </button>
    </div>
    {open && <div id={panel} className="org-report-review__body">
      {(prior || status) && <p role="status" aria-live="polite" aria-atomic="true">
        {prior && <span data-testid="report-state" data-suspended={prior.suspended ? "true" : "false"}>
          {prior.suspended ? copy.suspended : copy.active} · {copy.generation} {prior.generation}
        </span>}
        {status}
      </p>}
      {prior && <div ref={confirmation} tabIndex={-1} id={description} className="org-report-review__context">
        <p><strong>{copy[action]} · {label}</strong></p>
        <p>{copy.effect}</p>
      </div>}
      {(state.kind === "ready" || state.kind === "confirm" || state.kind === "inspecting" || state.kind === "saving") &&
        <div className="org-report-review__actions">
          {prior && <button type="button" className="org-button" disabled={state.kind !== "ready"}
            data-testid={`report-${action}`} aria-describedby={description} onClick={select}>{copy[action]}</button>}
          <button type="button" className="org-button" data-testid="report-cancel" onClick={cancel}
            disabled={state.kind === "saving"}>{copy.cancel}</button>
        </div>}
      {state.kind === "confirm" && <button type="button" className="org-button org-report-review__confirm"
        data-testid="report-confirm" aria-describedby={description} onClick={confirm}>
        {copy.confirm[action]}
      </button>}
    </div>}
  </section>;
}
