import { useId } from "react";
import { CERTIFICATE_STATES, type CertificateState } from "./contracts.ts";
import { CERTIFICATE_STATE_LABELS } from "./filterLabels.ts";
import "./certificateStateFilter.css";

export function CertificateStateFilter({ value, onChange }: {
  readonly value?: CertificateState | null;
  readonly onChange: (value: CertificateState | null) => void;
}) {
  const descriptionId = useId();
  return (
    <div className="rm-certificate-state-filter">
      <select aria-label="보고 인증서 만료 상태" aria-describedby={descriptionId}
        data-testid="certificate-state-filter" value={value ?? ""} onChange={event => {
          const selected = event.currentTarget.value;
          onChange(CERTIFICATE_STATES.find(state => state === selected) ?? null);
        }}>
        <option value="">보고 인증서 만료 상태 전체</option>
        {CERTIFICATE_STATES.map(state => (
          <option key={state} value={state}>{CERTIFICATE_STATE_LABELS[state]}</option>
        ))}
      </select>
      <span id={descriptionId} className="rm-list-secondary">
        현재 등록 결속에서 서버가 마지막으로 수락한 보고의 인증서를 확인합니다.
        목록과 검색 결과 전체 선택은 표시 목록의 첫 페이지 조회 시각을 기준으로 합니다.
        현재 인증서의 신뢰·폐기 여부는 이 조회로 확인할 수 없습니다.
      </span>
    </div>
  );
}
