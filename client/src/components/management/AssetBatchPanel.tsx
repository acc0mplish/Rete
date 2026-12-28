import { useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AssetBatch, AssetRecord, Inventory, InventoryError, InventoryResult, ManagementSession } from "./contracts.ts";
import { compareAssetGeneration, matchesGeneration, parseAssetBatch } from "./assetBatchInput.ts";
import type { GenerationFilter } from "./assetBatchInput.ts";
import { assetBatchLabels } from "./assetBatchLabels.ts";
import { AssetEvidence } from "./AssetEvidence.tsx";
import { AssetEvidenceFilters } from "./AssetEvidenceFilters.tsx";
import { AssetFirstReceipt, receiptKind, type ReceiptKind } from "./AssetFirstReceipt.tsx";
import { matchesAssetEvidence } from "./assetEvidence.ts";
import type { EventOption, ReportOption } from "./assetEvidence.ts";
import "./assetBatch.css";

interface AssetBatchProps {
  readonly inventory: Pick<Inventory, "getAssetBatch">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

const STATUS_LABELS = {
  planned: "설치 예정",
  active: "활성 등록",
  retired: "퇴역",
  missing: "확인 가능한 기록 없음",
} satisfies Record<AssetRecord["kind"] | "missing", string>;

interface ResultRow {
  readonly id: string;
  readonly expected: number | null;
  readonly record: AssetRecord | null;
}

type BatchState =
  | { kind: "idle" | "loading" | "error" }
  | { kind: "invalid"; line: number }
  | { kind: "ready"; asOf: string; rows: readonly ResultRow[] };

function BatchResults({ rows, asOf, session }: {
  rows: readonly ResultRow[];
  asOf: string;
  session: ManagementSession;
}) {
  const [event, setEvent] = useState<EventOption>("all");
  const [report, setReport] = useState<ReportOption>("all");
  const [generation, setGeneration] = useState<GenerationFilter>("all");
  const [receipt, setReceipt] = useState<ReceiptKind | "all">("all");
  const supportsFirstReceipt = session.assetBatchFirstReceiptSupported === true;
  const counts = { planned: 0, active: 0, retired: 0, missing: 0 };
  let mismatches = 0;
  const results = rows.map(row => {
    const status: keyof typeof STATUS_LABELS = row.record?.kind ?? "missing";
    const comparison = compareAssetGeneration(row.record, row.expected);
    counts[status]++;
    if (comparison === "mismatch") mismatches++;
    return { ...row, status, comparison };
  });
  const shown = results.filter(({ record, expected }) =>
    matchesAssetEvidence(record, asOf, event, report) && matchesGeneration(record, expected, generation) &&
    (!supportsFirstReceipt || receipt === "all" || receiptKind(record) === receipt));

  return (
    <>
      <p data-testid="asset-batch-summary">
        {STATUS_LABELS.planned} {counts.planned}건 · {STATUS_LABELS.active} {counts.active}건 ·{" "}
        {STATUS_LABELS.retired} {counts.retired}건 · {STATUS_LABELS.missing} {counts.missing}건 · 불일치 {mismatches}건
        <br />
        조회 기준 시각 <time dateTime={asOf}>{asOf.replace("T", " ").replace("Z", " UTC")}</time>
      </p>
      <AssetEvidenceFilters event={event} report={report} onEvent={setEvent} onReport={setReport}
        generation={generation} onGeneration={setGeneration}
        {...(supportsFirstReceipt ? { receipt, onReceipt: setReceipt } : {})}
        total={results.length} shown={shown.length} />
      {shown.length > 0 && <ul className="onboarding-list">
        {shown.map(({ id, expected, record, status, comparison }) => (
          <li key={id} className="onboarding-row" data-testid="asset-batch-row">
            <strong><bdi className="org-mono">{id}</bdi> · {STATUS_LABELS[status]}</strong>
            <dl>
              <dt>사업장</dt><dd>{record ? <bdi>{session.scope.sites.find(site => site.id === record.siteId)?.label ??
                record.siteId}</bdi> : "—"}</dd>
              <dt>기대 세대</dt><dd>{expected ?? "—"}</dd>
              <dt>등록 세대</dt><dd>{record && record.kind !== "planned" ? record.generation : "—"}</dd>
              <dt>대조 결과</dt><dd>{assetBatchLabels[comparison]}</dd>
              {comparison === "mismatch" && <>
                <dt>불일치 방향</dt><dd>{matchesGeneration(record, expected, "higher")
                  ? "등록 세대가 기대보다 높음" : "등록 세대가 기대보다 낮음"}</dd>
              </>}
              <AssetEvidence record={record} asOf={asOf} />
              {supportsFirstReceipt && record?.kind === "active" && <AssetFirstReceipt record={record} />}
            </dl>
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
    const origin = activeSession.current;
    current.current = controller;
    setState({ kind: "loading" });
    let result: InventoryResult<AssetBatch> | undefined;
    try {
      result = await inventory.getAssetBatch?.(parsed.rows.map(row => row.id), {
        scopeRevision: session.scopeRevision, signal: controller.signal,
        ...(session.assetBatchFirstReceiptSupported === true ? { includeFirstReceipt: true } : {}),
      });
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
    const { data } = result;
    if (data.scopeRevision !== session.scopeRevision) {
      setState({ kind: "idle" });
      onAccessError({ status: 403, code: "forbidden" });
      return;
    }
    const sites = new Set(session.scope.sites.map(site => site.id));
    if (data.items.length !== parsed.rows.length ||
      data.items.some(({ id, record }, index) => id !== parsed.rows[index]?.id || (record && !sites.has(record.siteId)))) {
      setState({ kind: "error" });
      return;
    }
    setState({
      kind: "ready",
      asOf: data.asOf,
      rows: data.items.map(({ id, record }, index) => ({ id, record, expected: parsed.rows[index]?.expected ?? null })),
    });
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
        <p id={hintId}>한 줄에 설치본 ID 하나를 입력하세요. 기대 세대는 ID 뒤에 공백 또는 탭으로 구분해 입력할 수 있습니다. 최대 20개.</p>
        <div><button type="submit" className="org-button" data-testid="asset-batch-read"
          disabled={state.kind === "loading"}>일괄 조회</button></div>
      </form>
      {state.kind === "invalid" && <p role="alert">{state.line}행 입력을 확인하세요.</p>}
      {state.kind === "error" && <p role="alert">설치본 기록을 불러오지 못했습니다. 다시 조회해 주세요.</p>}
      <div role="status">
        {state.kind === "loading" && <p>설치본 기록을 조회하는 중입니다.</p>}
      </div>
      {state.kind === "ready" && <BatchResults rows={state.rows} asOf={state.asOf} session={session} />}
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
