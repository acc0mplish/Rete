import { useId } from "react";
import { DESKTOP_CHANGES, type DesktopChange } from "./contracts.ts";
import { DESKTOP_CHANGE_LABELS } from "./filterLabels.ts";
import "./desktopChangeFilter.css";

export function DesktopChangeFilter({ value, onChange }: {
  readonly value?: DesktopChange | null;
  readonly onChange: (value: DesktopChange | null) => void;
}) {
  const descriptionId = useId();
  return (
    <div className="rm-desktop-change-filter">
      <select aria-label="데스크톱 빌드 변화" aria-describedby={descriptionId} data-testid="desktop-change-filter"
        value={value ?? ""} onChange={event => {
          const selected = event.currentTarget.value;
          onChange(DESKTOP_CHANGES.find(change => change === selected) ?? null);
        }}>
        <option value="">데스크톱 빌드 변화 전체</option>
        {DESKTOP_CHANGES.map(change => <option key={change} value={change}>{DESKTOP_CHANGE_LABELS[change]}</option>)}
      </select>
      <span id={descriptionId} className="rm-list-secondary">
        현재 등록 결속에서 서버가 수락한 최근 두 보고의 동일 OS 빌드를 비교합니다.
        보고나 빌드 정보가 부족하거나 OS가 다르면 비교할 수 없습니다.
        보고 정지·수집 지연 기기도 포함하며, 업데이트 성공·사용 권한·실시간 상태를 판단할 수 없습니다.
      </span>
    </div>
  );
}
