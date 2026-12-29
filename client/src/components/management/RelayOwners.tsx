import { useId, useLayoutEffect, useRef, useState } from "react";
import { RelayOwnerAction } from "./RelayOwnerAction.tsx";
import { useImeForm } from "./useImeForm.ts";
import { allAssignedTo, validOwnerId, type RelayOwnerApproval, type RelayOwnerView } from "./useRelayOwner.ts";
import "./relayOwners.css";

export function RelayOwners({ view, actorId, approval, busy, onRead, onClose, onReview, onConfirm, onCancel }: {
  view: RelayOwnerView;
  actorId: string;
  approval: RelayOwnerApproval | null;
  busy: boolean;
  onRead: () => void;
  onClose: () => void;
  onReview: (ownerId: string | null) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const imeForm = useImeForm();
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [ownerId, setOwnerId] = useState("");
  const { item, summary } = view;
  const review = (target: string | null) => {
    if (summary && (target === null || validOwnerId(target)) && !allAssignedTo(summary, target)) onReview(target);
  };

  useLayoutEffect(() => { if (!approval) heading.current?.focus(); }, [summary, approval]);

  return <section id={id} className="relay-owners" aria-labelledby={`${id}-title`} aria-busy={busy}>
    <h4 id={`${id}-title`} tabIndex={-1} ref={heading}>중계 번호 {item.pool} 담당 관리</h4>
    <p>영향 대수 {item.affected}대 · 담당 관리는 읽음 처리, 자동 복구, 등록 승인과 별개입니다.</p>
    <div className="relay-notice-actions">
      <button type="button" className="org-button" disabled={busy} onClick={onRead}
        data-testid="relay-owner-read">{summary ? "담당 다시 조회" : "담당 조회"}</button>
      <button type="button" className="org-button" onClick={onClose}>담당 관리 닫기</button>
    </div>
    {summary && <>
      <dl aria-label="현재 담당 현황">
        <div><dt>미지정</dt><dd>{summary.unassigned}대</dd></div>
        <div><dt>권한이 바뀐 담당</dt><dd>{summary.orphaned}대</dd></div>
        {summary.owners.map(owner => <div key={owner.id}>
          <dt>담당 관리자 {owner.id}</dt><dd>{owner.count}대</dd>
        </div>)}
      </dl>
      {approval ? <RelayOwnerAction approval={approval} busy={busy} onConfirm={onConfirm} onCancel={onCancel} /> :
        <form className="relay-owner-form" {...imeForm} onSubmit={event => { event.preventDefault(); review(ownerId); }}>
          <label htmlFor={`${id}-owner`}>관리자 ID</label>
          <input id={`${id}-owner`} value={ownerId} autoComplete="off" spellCheck={false}
            aria-describedby={`${id}-hint`} aria-invalid={ownerId !== "" && !validOwnerId(ownerId)}
            disabled={busy} onChange={event => setOwnerId(event.currentTarget.value)} />
          <p id={`${id}-hint`}>현재 조직의 구성원 화면에서 관리자 ID를 확인해 입력하세요. 영문, 숫자, 밑줄, 하이픈 1~64자.</p>
          <div className="relay-notice-actions">
            <button type="submit" className="org-button"
              disabled={busy || !validOwnerId(ownerId) || allAssignedTo(summary, ownerId)}>담당 지정</button>
            <button type="button" className="org-button" onClick={() => review(actorId)}
              disabled={busy || !validOwnerId(actorId) || allAssignedTo(summary, actorId)}>본인 지정</button>
            <button type="button" className="org-button" onClick={() => review(null)}
              disabled={busy || allAssignedTo(summary, null)}>담당 해제</button>
          </div>
        </form>}
    </>}
  </section>;
}
