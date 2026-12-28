import { useId } from "react";
import { PREFLIGHT_CHANGES, type PreflightChange } from "./contracts.ts";
import { PREFLIGHT_CHANGE_LABELS } from "./filterLabels.ts";
import "./preflightChangeFilter.css";

export function PreflightChangeFilter({ value, onChange }: {
  readonly value?: PreflightChange | null;
  readonly onChange: (value: PreflightChange | null) => void;
}) {
  const descriptionId = useId();
  return (
    <div className="rm-preflight-change-filter">
      <select aria-label="플랫폼 점검 변화" aria-describedby={descriptionId} data-testid="preflight-change-filter"
        value={value ?? ""} onChange={event => {
          const selected = event.currentTarget.value;
          onChange(PREFLIGHT_CHANGES.find(change => change === selected) ?? null);
        }}>
        <option value="">플랫폼 점검 변화 전체</option>
        {PREFLIGHT_CHANGES.map(change => (
          <option key={change} value={change}>{PREFLIGHT_CHANGE_LABELS[change]}</option>
        ))}
      </select>
      <span id={descriptionId} className="rm-list-secondary">
        {value === "windows" && "설치 범위·서비스·트레이·로그인 세션 중 하나 이상 변경된 기기를 찾습니다. "}
        현재 등록에서 수락된 최근 두 보고에 점검 결과가 있고, OS가 같으며 순번이 연속이고 수신 시각이 역행하지 않을 때 비교합니다.
        재실행 필요는 비교 가능 여부와 관계없이 최신 macOS 화면 또는 입력 점검 결과로 찾습니다.
        보고 지연·정지·수집 장애 기기도 포함합니다. 실제 권한·설치 성공·재실행 여부는 이 보고로 확인할 수 없습니다.
      </span>
    </div>
  );
}
