import { useId, useLayoutEffect, useRef } from "react";
import type { EnrollmentHold, EnrollmentHoldCommand } from "./enrollmentHoldTypes.ts";

export function EnrollmentHoldCounts({ hold }: { hold: Pick<EnrollmentHold, "approved" | "proofs" | "codes"> }) {
  return <dl className="mgmt-hold__counts">
    <div><dt>기존 승인</dt><dd>{hold.approved}건</dd></div>
    <div><dt>증명 기록</dt><dd>{hold.proofs}건</dd></div>
    <div><dt>미사용 시험 코드</dt><dd>{hold.codes}개</dd></div>
  </dl>;
}

export function EnrollmentHoldConfirm({ action, hold, onConfirm, onCancel }: {
  action: EnrollmentHoldCommand["action"];
  hold: EnrollmentHold;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const detailsId = useId();
  const pause = action === "pause";
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    cancelButton.current?.focus();
    return () => element.close();
  }, []);

  return <dialog ref={dialog} className="mgmt-hold__dialog" aria-labelledby={titleId} aria-describedby={detailsId}
    onCancel={event => {
      event.preventDefault();
      onCancel();
    }}>
    <h3 id={titleId}>{pause ? "신규 등록을 일시 정지할까요?" : "신규 등록을 재개할까요?"}</h3>
    <div id={detailsId}>
      {pause ? <>
        <p>아래 승인·증명·시험 코드가 무효화됩니다. 미사용 시험 코드는 만료로 줄어들 수 있습니다.</p>
        <EnrollmentHoldCounts hold={hold} />
        <p>정지 중에는 설정을 통한 기기 추가·교체·이동도 차단됩니다. 기존 기기의 보고는 계속됩니다.</p>
      </> : <p>신규 등록을 다시 허용합니다. 이전 승인·증명·시험 코드는 자동으로 복구되지 않습니다. 필요한 등록은 다시 검토해 주세요.</p>}
    </div>
    <div className="mgmt-hold__actions">
      <button type="button" className="org-button" data-testid="hold-cancel" ref={cancelButton} onClick={onCancel}>취소</button>
      <button type="button" className="org-button" data-testid="hold-confirm" onClick={onConfirm}>
        {pause ? "일시 정지 확인" : "등록 재개 확인"}
      </button>
    </div>
  </dialog>;
}
