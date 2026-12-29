import { useLayoutEffect, useRef, useState } from "react";
import type {
  EnrollmentCodeSummary, InventoryError, InventoryResult, ManagementSession, OnboardingPage,
} from "./contracts.ts";
import type { OnboardingReader } from "./useOnboardingQueue.ts";
import { filterCodeSummary, type CodeFilter } from "./codeSummaryFilter.ts";
import { codeSummaryLabels } from "./codeSummaryLabels.ts";
import "./codeSummary.css";

interface EnrollmentCodeSummaryPanelProps {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly page: OnboardingPage;
  readonly onAccessError: (error: InventoryError) => void;
}

type SummaryState =
  | { kind: "idle" | "loading" | "failed" | "denied" }
  | { kind: "ready"; data: EnrollmentCodeSummary };

export function EnrollmentCodeSummaryPanel({
  inventory, session, page, onAccessError,
}: EnrollmentCodeSummaryPanelProps) {
  const [state, setState] = useState<SummaryState>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);

  function cancel() {
    const controller = active.current;
    active.current = null;
    controller?.abort();
  }

  useLayoutEffect(() => {
    setState({ kind: "idle" });
    return cancel;
  }, [inventory, session, page, onAccessError]);

  async function read() {
    if (active.current || !inventory.enrollmentCodeSummary || state.kind === "denied") return;
    const candidates = page.items.filter(row =>
      row.stage === "planned" && row.generation === null && row.reviewState === "approved");
    if (!candidates.length) return;

    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    const { scopeRevision, organization } = session;
    let result: InventoryResult<EnrollmentCodeSummary>;
    try {
      result = await inventory.enrollmentCodeSummary(candidates.map(row => row.id), {
        scopeRevision, signal: controller.signal,
      });
    } catch {
      result = { ok: false, error: { status: 503, code: "unavailable" } };
    }

    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      if (active.current === controller) {
        active.current = null;
        setState({ kind: "denied" });
      }
      // The parent checks that the originating session still applies.
      onAccessError(result.error);
      return;
    }
    if (active.current !== controller) return;
    active.current = null;
    const data = result.ok ? result.data : null;
    const matches = data && data.organizationId === organization.id && data.scopeRevision === scopeRevision &&
      data.items.length === candidates.length && candidates.every((row, index) =>
        data.items[index]?.id === row.id && data.items[index]?.siteId === row.siteId);
    setState(matches ? { kind: "ready", data } : { kind: "failed" });
  }

  const open = state.kind !== "idle";
  return (
    <div className={open ? "rm-code-summary" : undefined} data-testid={open ? "code-summary" : undefined}
      role={open ? "region" : undefined} aria-label={open ? "본인 시험 코드 상태" : undefined}>
      <div className="onboarding-actions">
        <button type="button" className="org-button" data-testid="code-summary-read"
          disabled={state.kind === "loading" || state.kind === "denied"} onClick={() => void read()}>
          {open ? "시험 코드 상태 다시 조회" : "본인 시험 코드 상태 조회"}
        </button>
        {open && <button type="button" className="org-button" onClick={() => {
          cancel();
          setState({ kind: "idle" });
        }}>닫기</button>}
      </div>
      {state.kind === "loading" && <p role="status">시험 코드 상태를 조회하는 중입니다.</p>}
      {state.kind === "failed" && <p role="alert">시험 코드 상태를 조회하지 못했습니다.</p>}
      {state.kind === "denied" && <p role="alert">시험 코드 상태를 조회할 권한이 없습니다.</p>}
      {state.kind === "ready" && <ReadyCodeSummary data={state.data} />}
    </div>
  );
}

function ReadyCodeSummary({ data }: { readonly data: EnrollmentCodeSummary }) {
  const [filter, setFilter] = useState<CodeFilter>("all");
  const { counts, rows } = filterCodeSummary(data.items, filter);
  const states = Object.keys(codeSummaryLabels) as (keyof typeof codeSummaryLabels)[];

  return (
    <>
      <p>현재 페이지의 사전 승인 기기를 본인의 서명 확인 기준으로 대조한 시험 코드 상태입니다.</p>
      <p>조회 시각 (UTC)
        <time dateTime={data.asOf}>
          <span>{data.asOf.slice(0, 10)}</span>{" "}
          <span>{data.asOf.slice(11).replace(/Z$/, "")}</span>
        </time>
      </p>
      <p>실제 기기 등록 여부는 별도로 확인해야 합니다.</p>
      <label className="rm-code-summary-filter">
        시험 코드 상태 필터
        <select data-testid="code-summary-filter" value={filter}
          onChange={event => setFilter(event.currentTarget.value as CodeFilter)}>
          <option value="all">전체 ({counts.all}건)</option>
          {states.map(state => (
            <option key={state} value={state}>{codeSummaryLabels[state]} ({counts[state]}건)</option>
          ))}
        </select>
      </label>
      <p role="status" data-testid="code-summary-count">전체 {counts.all}건 중 {rows.length}건 표시</p>
      {rows.length === 0 ? <p>표시할 시험 코드 상태가 없습니다.</p> : (
        <ul>
          {rows.map(row => (
            <li key={row.id} data-testid="code-summary-row">
              <strong>{row.id}</strong> <span>{codeSummaryLabels[row.state]}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
