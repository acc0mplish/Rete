import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  supportCommand,
  type ReviewedAssignment, type SupportAction, type SupportQueueCallbacks, type SupportReview,
} from "../../../management/supportQueue.ts";
import { advisorQueueView, supportMutationAccepted, type AdvisorQueuePhase } from "../../../management/supportAdvisor.ts";
import "./supportQueue.css";

const copy = {
  ko: {
    title: "지원 배정 대기열", refresh: "다시 조회", loading: "배정 이력 조회 중",
    error: "배정 이력을 확인할 수 없습니다. 다시 조회하세요.", empty: "배정 요청 없음",
    generation: "등록 세대", history: "배정 이력", yours: "내 배정", confirm: "선택한 작업 적용", cancel: "취소",
    "waiting-host": "호스트 확인 대기", "waiting-stop": "호스트 종료 확인 대기", retired: "이전 등록",
    open: "배정 요청", claim: "담당 배정", "controller-ack": "제어기 확인",
    "host-ack": "호스트 확인", revoke: "배정 회수", offboard: "담당자 제외", "host-stop": "호스트 종료 확인",
    "consent-requested": "사용자 동의 요청", "consent-approved": "사용자 동의 승인",
    "consent-denied": "사용자 동의 거절", "consent-consumed": "사용자 동의 사용",
    actions: { claim: "담당 맡기", "controller-ack": "제어기 확인 기록", revoke: "배정 회수", offboard: "담당자 제외" },
    phases: { waiting: "대기", "in-progress": "진행 중", completed: "완료" },
  },
  en: {
    title: "Support queue", refresh: "Refresh", loading: "Loading support history",
    error: "Could not verify support history. Refresh to try again.", empty: "No support requests",
    generation: "Registration generation", history: "Assignment history", yours: "Assigned to you",
    confirm: "Apply selected action", cancel: "Cancel",
    "waiting-host": "Waiting for host confirmation", "waiting-stop": "Waiting for host stop confirmation",
    retired: "Previous registration",
    open: "Request opened", claim: "Operator assigned", "controller-ack": "Controller acknowledged",
    "host-ack": "Host acknowledged", revoke: "Assignment revoked", offboard: "Operator offboarded",
    "host-stop": "Host stop confirmed",
    "consent-requested": "User consent requested", "consent-approved": "User consent approved",
    "consent-denied": "User consent declined", "consent-consumed": "User consent used",
    actions: { claim: "Claim assignment", "controller-ack": "Record controller acknowledgment",
      revoke: "Revoke assignment", offboard: "Offboard operator" },
    phases: { waiting: "Waiting", "in-progress": "In progress", completed: "Completed" },
  },
};

interface Props {
  // Rotate on viewer replacement or scope change. Set to null on authorization loss.
  access: { viewerRevision: string; site: string } | null;
  callbacks: SupportQueueCallbacks;
  language: keyof typeof copy;
}

type State = { kind: "loading" | "error" } | { kind: "ready"; review: SupportReview };

const phases: readonly AdvisorQueuePhase[] = ["waiting", "in-progress", "completed"];

export function SupportQueue({ access, callbacks, language }: Props) {
  return access && <ScopedQueue key={JSON.stringify([access.viewerRevision, access.site])}
    site={access.site} callbacks={callbacks} language={language} />;
}

function ScopedQueue({ site, callbacks, language }: Omit<Props, "access"> & { site: string }) {
  const labels = copy[language];
  const heading = useId();
  const refresh = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>({ kind: "loading" });
  const [selection, select] = useState<{ item: ReviewedAssignment; action: SupportAction } | null>(null);

  const run = useCallback(async (
    operation: (signal: AbortSignal) => Promise<SupportReview>,
    validate?: (review: SupportReview) => boolean,
  ) => {
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    select(null);
    setState({ kind: "loading" });
    try {
      const review = await operation(current.signal);
      if (!current.signal.aborted) {
        setState(advisorQueueView(review, site) && (!validate || validate(review))
          ? { kind: "ready", review } : { kind: "error" });
      }
    } catch {
      if (!current.signal.aborted) setState({ kind: "error" });
    }
  }, [site]);

  useEffect(() => {
    void run(signal => callbacks.list(site, signal));
    return () => request.current?.abort();
  }, [callbacks, run, site]);

  function submit() {
    if (!selection || state.kind !== "ready") return;
    const previous = state.review;
    const command = supportCommand(previous, selection.item, selection.action);
    if (command) {
      refresh.current?.focus();
      void run(signal => callbacks.mutate(command, signal),
        review => supportMutationAccepted(previous, command, review));
    }
  }

  const view = state.kind === "ready" ? advisorQueueView(state.review, site) : null;
  return <section className="mgmt-support-queue" aria-labelledby={heading} lang={language}>
    <h2 id={heading}>{labels.title}</h2>
    <button ref={refresh} type="button" onClick={() => void run(signal => callbacks.list(site, signal))}>
      {labels.refresh}
    </button>
    <p role="status">{state.kind === "loading" ? labels.loading :
      view && view.items.length === 0 ? labels.empty : ""}</p>
    {state.kind === "error" && <p role="alert">{labels.error}</p>}
    {view && phases.map(phase => {
      const entries = view.phases[phase];
      return entries.length === 0 ? null : <Fragment key={phase}>
        <h3 data-phase={phase}>{labels.phases[phase]}</h3>
        {entries.map(({ item, status, owned }) => <article key={item.revision} data-phase={phase}>
          <h3>{item.deviceId} · {labels.generation} {item.generation}</h3>
          <p>{labels[status]}{owned ? ` · ${labels.yours}` : ""}</p>
          <details>
            <summary>{labels.history}</summary>
            <ol>{item.events.map(({ action, at }, index) => <li key={index}>
              {labels[action]} <time dateTime={at}>{at}</time>
            </li>)}</ol>
          </details>
          <div className="mgmt-support-queue-actions">
            {item.actions.map(action => <button key={action} type="button"
              aria-pressed={selection?.item === item && selection.action === action}
              onClick={() => select({ item, action })}>{labels.actions[action]}</button>)}
            {selection?.item === item && <div role="group" aria-label={labels.actions[selection.action]}>
              <button type="button" onClick={submit}>{labels.confirm}</button>
              <button type="button" onClick={() => {
                refresh.current?.focus();
                select(null);
              }}>{labels.cancel}</button>
            </div>}
          </div>
        </article>)}
      </Fragment>;
    })}
  </section>;
}
