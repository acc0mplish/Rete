import type { DeviceShareFilter } from "./deviceShares.ts";

type Props = {
  value: DeviceShareFilter;
  onChange: (next: DeviceShareFilter) => void;
  total: number;
  expiring: number;
  matched: number;
};

export function DeviceShareFilters({ value, onChange, total, expiring, matched }: Props) {
  return <div className="rm-device-shares">
    <label>
      팀 ID 또는 이름 검색
      <input type="search" data-testid="device-share-query" value={value.query}
        onChange={event => onChange({ ...value, query: event.currentTarget.value })} />
    </label>
    <label>
      <input type="checkbox" data-testid="device-share-soon" checked={value.soon}
        onChange={event => onChange({ ...value, soon: event.currentTarget.checked })} />
      15분 내 만료 예정만
    </label>
    <button type="button" className="rm-assignment-button" data-testid="device-share-reset"
      onClick={() => onChange({ query: "", soon: false })}>초기화</button>
    <p role="status" data-testid="device-share-summary">
      조회 시점 기준 전체 {total}건 · 15분 내 만료 {expiring}건 · 일치 {matched}건
      {matched === 0 && <><br />조건에 일치하는 공유가 없습니다.</>}
    </p>
  </div>;
}
