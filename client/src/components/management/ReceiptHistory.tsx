import { useId, useState } from "react";
import { AssignmentReceiptView } from "./AssignmentReceiptView.tsx";
import type { InventoryError, ScopeRevision } from "./contracts.ts";
import { useReceiptHistory } from "./useReceiptHistory.ts";
import type { ReceiptReader } from "./useReceiptHistory.ts";
import { useImeForm } from "./useImeForm.ts";
import "./receiptHistory.css";

interface ReceiptHistoryProps {
  readonly inventory: ReceiptReader;
  readonly scopeRevision: ScopeRevision;
  readonly onAccessError: (error: InventoryError) => void;
}

function ReceiptHistoryList({ inventory, scopeRevision, onAccessError }: ReceiptHistoryProps) {
  const imeForm = useImeForm();
  const [device, setDevice] = useState("");
  const [operationId, setOperationId] = useState("");
  const detailId = useId();
  const history = useReceiptHistory(inventory, scopeRevision, onAccessError);
  const { detail, failure, pageNumber, selected } = history;
  const expired = failure?.code === "cursor-expired";
  const inconsistent = detail.kind === "error" && detail.error.status === 404;
  const page = inconsistent ? null : history.page;

  return <div className="receipt-history-list">
    <form className="receipt-history-filters" {...imeForm} onSubmit={event => {
      event.preventDefault();
      history.apply({ device, operationId });
    }}>
      <label>
        기기 ID
        <input type="search" data-testid="history-device" value={device}
          onChange={event => setDevice(event.currentTarget.value)}
          maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"} />
      </label>
      <label>
        작업 ID
        <input type="search" data-testid="history-operation" value={operationId}
          onChange={event => setOperationId(event.currentTarget.value)} maxLength={36}
          pattern="[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}" />
      </label>
      <div className="receipt-history-actions">
        <button type="submit" className="org-button" data-testid="history-apply">적용</button>
        <button type="button" className="org-button" data-testid="history-reset" onClick={() => {
          setDevice("");
          setOperationId("");
          history.reset();
        }}>초기화</button>
      </div>
    </form>

    {failure || inconsistent ? <div role="alert">
      <p>{inconsistent ? "분류 결과를 확인할 수 없습니다. 목록을 다시 조회하세요."
        : expired ? "목록 페이지가 만료되었습니다." : "분류 작업을 조회할 수 없습니다."}</p>
      <button type="button" className="org-button" onClick={history.first}>
        {expired ? "첫 페이지로 돌아가기" : "다시 조회"}
      </button>
    </div> : <p role="status">
      {page ? `총 ${page.total}건 · ${pageNumber}페이지` : "분류 작업을 불러오는 중입니다."}
      {page?.total === 0 && " · 조건에 맞는 분류 작업이 없습니다."}
    </p>}

    {page && page.items.length > 0 && <ul className="receipt-history-rows">
      {page.items.map(summary => {
        const open = selected === summary;
        const id = `${detailId}-${summary.operationId}`;
        return <li key={summary.operationId} className="receipt-history-row" data-testid="history-row">
          <strong>{summary.operationId}</strong>
          <span>완료 시각 <time dateTime={summary.completedAt}>{summary.completedAt}</time></span>
          <span>{summary.updated}대 변경 · {summary.targetCount - summary.updated}대 동일</span>
          <button type="button" className="org-button" data-testid="history-open" aria-expanded={open}
            aria-controls={id} aria-label={`${summary.operationId} 분류 결과 ${open ? "닫기" : "보기"}`}
            onClick={() => history.open(summary)}>{open ? "결과 닫기" : "결과 보기"}</button>
          <div id={id} hidden={!open}>
            {open && (detail.kind === "ready" && !detail.refreshing
              ? <AssignmentReceiptView check={{ kind: "ready", receipt: detail.data }} onCheck={() => history.open(summary)} />
              : detail.kind === "error"
                ? <p role="alert">분류 결과를 조회할 수 없습니다. 결과를 닫고 다시 열어 주세요.</p>
                : <p role="status">분류 결과를 확인하는 중입니다.</p>)}
          </div>
        </li>;
      })}
    </ul>}

    <nav className="receipt-history-actions" aria-label="분류 작업 페이지">
      <button type="button" className="org-button" data-testid="history-prev"
        aria-disabled={!page || pageNumber === 1} onClick={page ? history.previous : undefined}>이전</button>
      <button type="button" className="org-button" data-testid="history-next"
        aria-disabled={!page?.nextCursor} onClick={page ? history.next : undefined}>다음</button>
    </nav>
  </div>;
}

export function ReceiptHistory(props: ReceiptHistoryProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <section className="org-card receipt-history" aria-label="내 분류 작업">
    <button type="button" className="org-button" data-testid="history-toggle"
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>내 분류 작업</button>
    <div id={id} hidden={!open}>
      {open && <ReceiptHistoryList {...props} />}
    </div>
  </section>;
}
