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

export function AssignmentReceiptView({ check, onCheck }: {
  readonly check: ReceiptCheck;
  readonly onCheck: () => void;
}) {
  if (check.kind === "ready") {
    const { receipt } = check;
    return <section className="rm-assignment" data-testid="assignment-receipt" aria-label="분류 결과">
      <p role="status">{receipt.updated}대 변경 · {receipt.targets.length - receipt.updated}대 동일</p>
      <p>완료 시각 <time dateTime={receipt.completedAt}>{receipt.completedAt}</time></p>
      <table className="rm-assignment-receipt-table" aria-label="기기별 분류 결과">
        <thead><tr><th scope="col">기기 ID</th><th scope="col">등록 세대</th><th scope="col">결과</th></tr></thead>
        <tbody>{receipt.targets.map(target => <tr key={target.id} data-testid="receipt-target">
          <th scope="row">{target.id}</th><td>{target.generation}</td>
          <td>{target.outcome === "updated" ? "변경" : "동일"}</td>
        </tr>)}</tbody>
      </table>
    </section>;
  }
  return <div className="rm-assignment">
    {check.kind === "checking" && <p role="status">분류 결과를 확인하는 중입니다.</p>}
    {check.kind === "unconfirmed" && <p role="status">분류 결과를 아직 확인하지 못했습니다.</p>}
    <div className="rm-assignment-actions">
      <button type="button" data-testid="check-receipt" disabled={check.kind === "checking"}
        onClick={onCheck}>분류 결과 확인</button>
    </div>
  </div>;
}
