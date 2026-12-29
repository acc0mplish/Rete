type RelayNoticeConfirmProps = {
  readonly pool: number;
  readonly affected: number;
  readonly unread: number;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
};

const formatCount = new Intl.NumberFormat("ko-KR");

export function RelayNoticeConfirm({ pool, affected, unread, busy, onConfirm, onCancel }: RelayNoticeConfirmProps) {
  return (
    <div className="relay-notice-confirm" role="group" aria-label={`중계 번호 ${pool} 알림 묶음 확인`}>
      <p>중계 번호 <strong>{pool}</strong>의 중계 알림 묶음을 확인할까요?</p>
      <p>현재 페이지에 보이는 기기만이 아니라 이 묶음에 포함된 영향 기기 {formatCount.format(affected)}대 전체가 확인 대상입니다.</p>
      <p>미확인 {formatCount.format(unread)}대는 이 관리자 계정에서 아직 확인하지 않은 대상 수입니다.</p>
      <p>확인은 이 관리자의 미확인 표시만 바꾸며, 실제 장애 해결이나 다른 관리자의 확인 상태에는 영향을 주지 않습니다.</p>
      <div className="relay-notice-actions">
        <button type="button" className="org-button" data-testid="relay-notice-confirm" disabled={busy} onClick={onConfirm}>
          묶음 확인
        </button>
        <button type="button" className="org-button" data-testid="relay-notice-cancel" disabled={busy} onClick={onCancel}>
          취소
        </button>
      </div>
    </div>
  );
}
