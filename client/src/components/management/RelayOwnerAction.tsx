import { useId, useLayoutEffect, useRef } from "react";
import type { RelayOwnerApproval } from "./useRelayOwner.ts";

export function RelayOwnerAction({ approval, busy, onConfirm, onCancel }: {
  approval: RelayOwnerApproval;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus(); }, []);

  return <div className="relay-notice-confirm" role="group" aria-labelledby={id}>
    <h4 id={id} ref={heading} tabIndex={-1}>담당 변경 최종 확인</h4>
    <p>중계 번호 {approval.item.pool} · 전체 대상 <strong>{approval.summary.affected}대</strong></p>
    {approval.ownerId === null
      ? <p>묶음 전체 담당을 해제합니다.</p>
      : <p>지정할 관리자 ID <strong>{approval.ownerId}</strong></p>}
    <div className="relay-notice-actions">
      <button type="button" className="org-button" disabled={busy} onClick={onConfirm}
        data-testid="relay-owner-confirm">담당 변경 확정</button>
      <button type="button" className="org-button" disabled={busy} onClick={onCancel}
        data-testid="relay-owner-cancel">취소</button>
    </div>
  </div>;
}
