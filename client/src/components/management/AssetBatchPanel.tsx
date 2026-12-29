import { useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AssetRecord, Inventory, InventoryError, InventoryResult, ManagementSession } from "./contracts.ts";
import { compareAssetGeneration, matchesGeneration, parseAssetBatch } from "./assetBatchInput.ts";
import type { GenerationFilter } from "./assetBatchInput.ts";
import { assetBatchLabels } from "./assetBatchLabels.ts";
import { readAssetBatches, type AssetReadRow } from "./assetBatchRead.ts";
import { receiptReviewReason } from "./assetReceiptReview.ts";
import { AssetException } from "./AssetException.tsx";
import { AssetEvidence } from "./AssetEvidence.tsx";
import { AssetEvidenceFilters } from "./AssetEvidenceFilters.tsx";
import { AssetHealthFilters } from "./AssetHealthFilters.tsx";
import { assetHealth, healthLabels, reportAge, reportAgeLabels, type AssetHealth, type ReportAge } from "./assetHealth.ts";
import { AssetFirstReceipt, receiptKind, type ReceiptKind } from "./AssetFirstReceipt.tsx";
import { AssetReceiptSummary } from "./AssetReceiptSummary.tsx";
import { RolloutWindow, rolloutLabels } from "./RolloutWindow.tsx";
import { matchesRollout, parseRolloutStart, rolloutAssessment, type RolloutFilter } from "./rolloutWindow.ts";
import { matchesAssetEvidence } from "./assetEvidence.ts";
import type { EventOption, ReportOption } from "./assetEvidence.ts";
import "./assetBatch.css";

interface AssetBatchProps {
  readonly inventory: Pick<Inventory, "getAssetBatch" | "enrollmentException">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

const STATUS_LABELS = {
  planned: "설치 예정",
  active: "활성 등록",
  retired: "퇴역",
  missing: "확인 가능한 기록 없음",
} satisfies Record<AssetRecord["kind"] | "missing", string>;

type BatchState =
  | { kind: "idle" | "loading" | "error" }
  | { kind: "invalid"; line: number }
  | { kind: "ready"; rows: readonly AssetReadRow[]; requestId: number };

function BatchResults({ rows, inventory, session, onAccessError }: AssetBatchProps & {
  rows: readonly AssetReadRow[];
}) {
  const [event, setEvent] = useState<EventOption>("all");
  const [report, setReport] = useState<ReportOption>("all");
  const [generation, setGeneration] = useState<GenerationFilter>("all");
  const [receipt, setReceipt] = useState<ReceiptKind | "all">("all");
  const [reviewOnly, setReviewOnly] = useState(false);
  const [site, setSite] = useState("");
  const [health, setHealth] = useState<AssetHealth | "all">("all");
  const [age, setAge] = useState<ReportAge | "all">("all");
  const [rolloutInput, setRolloutInput] = useState("");
  const [rolloutFilter, setRolloutFilter] = useState<RolloutFilter>("all");
  const exceptionKey = JSON.stringify([event, report, generation, receipt, reviewOnly, site, health,
    age, rolloutInput, rolloutFilter]);
  function changeHealth(value: AssetHealth | "all") {
    setHealth(value);
    setAge("all");
  }

  function changeRolloutInput(value: string) {
    setRolloutInput(value);
    setRolloutFilter("all");
  }

  const supportsFirstReceipt = session.assetBatchFirstReceiptSupported === true;
  const rolloutStart = supportsFirstReceipt ? parseRolloutStart(rolloutInput) : null;
  const reviewActive = supportsFirstReceipt && reviewOnly;
  const multipleBatches = rows.length > 20;
  const firstRow = rows[0];
  const counts = { planned: 0, active: 0, retired: 0, missing: 0 };
  let mismatches = 0;
  const results = rows.map(row => {
    const status: keyof typeof STATUS_LABELS = row.record?.kind ?? "missing";
    const comparison = compareAssetGeneration(row.record, row.expected);
    counts[status]++;
    if (comparison === "mismatch") mismatches++;
    const recentHealth = assetHealth(row);
    return { ...row, status, comparison, recentHealth,
      ageBand: recentHealth === "long-unreported" ? reportAge(row) : null,
      rollout: rolloutStart === null ? null : rolloutAssessment(row, rolloutStart),
      reviewReason: reviewActive ? receiptReviewReason(row) : null };
  });
  const shown = results.filter(({ record, expected, asOf, recentHealth, ageBand, reviewReason, rollout }) =>
    (site === "" || record?.siteId === site) && (health === "all" || recentHealth === health) &&
    (health !== "long-unreported" || age === "all" || ageBand === age) &&
    matchesAssetEvidence(record, asOf, event, report) && matchesGeneration(record, expected, generation) &&
    (!supportsFirstReceipt || receipt === "all" || receiptKind(record) === receipt) &&
    (!reviewActive || reviewReason !== null) && matchesRollout(rollout?.result ?? null, rolloutFilter));

  return (
    <>
      <p data-testid="asset-batch-summary">
        {STATUS_LABELS.planned} {counts.planned}건 · {STATUS_LABELS.active} {counts.active}건 ·{" "}
        {STATUS_LABELS.retired} {counts.retired}건 · {STATUS_LABELS.missing} {counts.missing}건 · 불일치 {mismatches}건
        <br />
        {multipleBatches ? "묶음별 조회 기준 시각은 다를 수 있습니다. 각 행의 조회 기준 시각을 확인하세요." :
          firstRow && <>조회 기준 시각 <time dateTime={firstRow.asOf}>
            {firstRow.asOf.replace("T", " ").replace("Z", " UTC")}
          </time></>}
      </p>
      {supportsFirstReceipt && <AssetReceiptSummary rows={rows} />}
      {supportsFirstReceipt && <RolloutWindow rows={rows} value={rolloutInput} onChange={changeRolloutInput}
        filter={rolloutFilter} onFilter={setRolloutFilter} />}
      <AssetHealthFilters rows={rows} sites={session.scope.sites} site={site} health={health}
        onSite={setSite} onHealth={changeHealth} age={age} onAge={setAge} />
      <AssetEvidenceFilters event={event} report={report} onEvent={setEvent} onReport={setReport}
        generation={generation} onGeneration={setGeneration}
        onResetHealth={() => {
          setSite("");
          changeHealth("all");
          changeRolloutInput("");
        }}
        {...(supportsFirstReceipt ? { receipt, onReceipt: setReceipt, reviewOnly, onReviewOnly: setReviewOnly } : {})}
        total={results.length} shown={shown.length} />
      {shown.length > 0 && <ul className="onboarding-list">
        {shown.map(({ id, expected, record, status, comparison, asOf, recentHealth, ageBand, reviewReason, rollout }) => (
          <li key={id} className="onboarding-row" data-testid="asset-batch-row">
            <strong><bdi className="org-mono">{id}</bdi> · {STATUS_LABELS[status]}</strong>
            <dl>
              <dt>사업장</dt><dd>{record ? <bdi>{session.scope.sites.find(site => site.id === record.siteId)?.label ??
                record.siteId}</bdi> : "—"}</dd>
              <dt>기대 세대</dt><dd>{expected ?? "—"}</dd>
              <dt>등록 세대</dt><dd>{record && record.kind !== "planned" ? record.generation : "—"}</dd>
              <dt>대조 결과</dt><dd>{assetBatchLabels[comparison]}</dd>
              {reviewReason !== null && <>
                <dt>확인 사유</dt><dd data-testid="asset-batch-review-reason">{reviewReason}</dd>
              </>}
              {comparison === "mismatch" && <>
                <dt>불일치 방향</dt><dd>{matchesGeneration(record, expected, "higher")
                  ? "등록 세대가 기대보다 높음" : "등록 세대가 기대보다 낮음"}</dd>
              </>}
              {multipleBatches && <>
                <dt>조회 기준 시각</dt>
                <dd><time dateTime={asOf}>{asOf.replace("T", " ").replace("Z", " UTC")}</time></dd>
              </>}
              <AssetEvidence record={record} asOf={asOf} />
              <dt>최근 보고 상태</dt><dd data-testid="asset-batch-health-row">{healthLabels[recentHealth]}</dd>
              {ageBand !== null && <>
                <dt>마지막 수신 후 경과</dt><dd data-testid="asset-batch-age-row">{reportAgeLabels[ageBand]}</dd>
              </>}
              {supportsFirstReceipt && record?.kind === "active" && <AssetFirstReceipt record={record} />}
              {rollout !== null && <>
                <dt>등록·첫 수신 대조</dt>
                <dd data-testid="asset-batch-window-row">{rolloutLabels[rollout.result]}</dd>
                {rollout.reason !== null && <>
                  <dt>시간 대조 사유</dt><dd data-testid="asset-batch-window-reason">{rollout.reason}</dd>
                </>}
              </>}
            </dl>
            {record?.kind === "planned" && <AssetException key={exceptionKey}
              inventory={inventory} session={session} id={id} record={record} onAccessError={onAccessError} />}
            {record?.kind === "active" && <>
              {record.suspended && <p className="org-notice org-notice--warn">보고 정지</p>}
              {record.collectionOutage && <p className="org-notice org-notice--warn">사업장 보고 수집 장애</p>}
            </>}
          </li>
        ))}
      </ul>}
    </>
  );
}

function AssetBatchForm({ inventory, session, onAccessError }: AssetBatchProps) {
  const [input, setInput] = useState("");
  const [state, setState] = useState<BatchState>({ kind: "idle" });
  const requestSequence = useRef(0);
  const current = useRef<AbortController | null>(null);
  const activeSession = useRef<object | null>(null);
  const hintId = useId();

  useLayoutEffect(() => {
    activeSession.current = {};
    setInput("");
    setState({ kind: "idle" });
    return () => {
      activeSession.current = null;
      current.current?.abort();
      current.current = null;
    };
  }, [inventory, session]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (current.current) return;
    const parsed = parseAssetBatch(input);
    if (!parsed.ok) {
      setState({ kind: "invalid", line: parsed.line });
      return;
    }

    const controller = new AbortController();
    const requestId = ++requestSequence.current;
    const origin = activeSession.current;
    current.current = controller;
    setState({ kind: "loading" });
    let result: InventoryResult<readonly AssetReadRow[]> | undefined;
    try {
      result = await readAssetBatches(inventory, session, parsed.rows, controller.signal);
    } catch {
      result = undefined;
    }

    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      if (origin !== null && activeSession.current === origin) {
        current.current?.abort();
        current.current = null;
        setState({ kind: "idle" });
      }
      onAccessError(result.error);
      return;
    }
    if (current.current !== controller || controller.signal.aborted) return;
    current.current = null;
    if (!result?.ok) {
      setState({ kind: "error" });
      return;
    }
    setState({ kind: "ready", rows: result.data, requestId });
  }

  return (
    <>
      <form className="onboarding-filters" onSubmit={submit}>
        <label>설치본 ID 목록
          <textarea data-testid="asset-batch-input" value={input} rows={5}
            autoComplete="off" autoCapitalize="none" spellCheck={false}
            aria-describedby={hintId} aria-invalid={state.kind === "invalid"}
            onChange={event => {
              current.current?.abort();
              current.current = null;
              setState({ kind: "idle" });
              setInput(event.target.value);
            }} />
        </label>
        <p id={hintId}>한 줄에 설치본 ID 하나를 입력하세요. 기대 세대는 ID 뒤에 공백 또는 탭으로 구분해 입력할 수 있습니다.
          최대 100개까지 입력할 수 있으며, 묶음당 최대 20개씩 조회합니다.</p>
        <div><button type="submit" className="org-button" data-testid="asset-batch-read"
          disabled={state.kind === "loading"}>일괄 조회</button></div>
      </form>
      {state.kind === "invalid" && <p role="alert">{state.line}행 입력을 확인하세요.</p>}
      {state.kind === "error" && <p role="alert">설치본 기록을 불러오지 못했습니다. 다시 조회해 주세요.</p>}
      <div role="status">
        {state.kind === "loading" && <p>설치본 기록을 조회하는 중입니다.</p>}
      </div>
      {state.kind === "ready" && <BatchResults key={state.requestId} rows={state.rows} inventory={inventory}
        session={session} onAccessError={onAccessError} />}
    </>
  );
}

export function AssetBatchPanel(props: AssetBatchProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className="rm-asset-batch">
      <button type="button" className="org-button" data-testid="asset-batch-toggle" aria-expanded={open}
        aria-controls={panelId} onClick={() => setOpen(value => !value)}>설치본 ID 일괄 대조</button>
      <div id={panelId} hidden={!open}>{open && <AssetBatchForm {...props} />}</div>
    </div>
  );
}
