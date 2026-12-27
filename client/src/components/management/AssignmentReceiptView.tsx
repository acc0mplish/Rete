import { useState } from "react";
import type { AssignmentReceipt, DeviceId } from "./contracts.ts";
import "./assignment.css";

export interface ReceiptOperation {
  readonly operationId: string;
  readonly targetIds: readonly DeviceId[];
}

export type ReceiptCheck =
  | { readonly kind: "available" | "checking" | "unconfirmed" }
  | { readonly kind: "ready"; readonly receipt: AssignmentReceipt };

export function matchesReceipt(operation: ReceiptOperation, receipt: AssignmentReceipt): boolean {
  return operation.operationId === receipt.operationId &&
    operation.targetIds.length === receipt.targets.length &&
    operation.targetIds.every((id, index) => id === receipt.targets[index]?.id);
}

type ReceiptFilter = "all" | AssignmentReceipt["targets"][number]["outcome"];

function ConfirmedReceipt({ receipt }: { readonly receipt: AssignmentReceipt }) {
  const [filter, setFilter] = useState<ReceiptFilter>("all");
  const total = receipt.targets.length;
  const unchanged = total - receipt.updated;
  const targets = filter === "all" ? receipt.targets : receipt.targets.filter(target => target.outcome === filter);

  return <section className="rm-assignment rm-assignment-receipt" data-testid="assignment-receipt" aria-label="분류 결과">
    <p role="status">{receipt.updated}대 변경 · {unchanged}대 동일</p>
    <p>완료 시각 <time dateTime={receipt.completedAt}>{receipt.completedAt}</time></p>
    <p>대상 {total}대</p>
    <p>스냅샷 해시 <code data-testid="receipt-hash">{receipt.snapshotHash}</code></p>
    <label className="rm-assignment-receipt-filter">
      결과 필터
      <select data-testid="receipt-filter" value={filter} onChange={event => setFilter(event.currentTarget.value as ReceiptFilter)}>
        <option value="all">전체 ({total})</option>
        <option value="updated">변경 ({receipt.updated})</option>
        <option value="unchanged">동일 ({unchanged})</option>
      </select>
    </label>
    <table className="rm-assignment-receipt-table" aria-label="기기별 분류 결과">
      <thead><tr><th scope="col">기기 ID</th><th scope="col">등록 세대</th><th scope="col">결과</th></tr></thead>
      <tbody>{targets.map(target => <tr key={target.id} data-testid="receipt-target">
        <th scope="row">{target.id}</th><td>{target.generation}</td>
        <td>{target.outcome === "updated" ? "변경" : "동일"}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}

export function AssignmentReceiptView({ check, onCheck }: {
  readonly check: ReceiptCheck;
  readonly onCheck: () => void;
}) {
  if (check.kind === "ready") return <ConfirmedReceipt key={check.receipt.operationId} receipt={check.receipt} />;
  return <div className="rm-assignment">
    {check.kind === "checking" && <p role="status">분류 결과를 확인하는 중입니다.</p>}
    {check.kind === "unconfirmed" && <p role="status">분류 결과를 아직 확인하지 못했습니다.</p>}
    <div className="rm-assignment-actions">
      <button type="button" data-testid="check-receipt" disabled={check.kind === "checking"}
        onClick={onCheck}>분류 결과 확인</button>
    </div>
  </div>;
}
