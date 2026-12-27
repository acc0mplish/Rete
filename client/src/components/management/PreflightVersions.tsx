import { VERSION_SOURCES, VERSION_STATES, VERSION_STATE_LABELS } from "./contracts.ts";
import type { BulkPreflightItem, PreflightVersionEvidence, VersionSource, VersionState } from "./contracts.ts";
import { VERSION_SOURCE_LABELS } from "./activeFilters.ts";

const seoulTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "medium", hourCycle: "h23",
});

export function PreflightTime({ value, localized }: { value: string; localized: boolean }) {
  if (!localized) return <time dateTime={value}>{value}</time>;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return <>확인 불가</>;
  return <time dateTime={value} className="rm-preflight-time">{seoulTime.format(date)} KST</time>;
}

export type VersionStateFilter = "all" | VersionState;
export type VersionSourceFilter = "all" | VersionSource;

export function matchesPreflightVersion(item: BulkPreflightItem, state: VersionStateFilter, source: VersionSourceFilter) {
  return (state === "all" || item.versionEvidence?.state === state) &&
    (source === "all" || item.versionEvidence?.source === source);
}

export function PreflightVersionFilters({ items, state, source, onState, onSource }: {
  items: readonly BulkPreflightItem[];
  state: VersionStateFilter;
  source: VersionSourceFilter;
  onState: (value: VersionStateFilter) => void;
  onSource: (value: VersionSourceFilter) => void;
}) {
  const states = { below: 0, met: 0, unknown: 0, unconfigured: 0 };
  const sources = { desktop: 0, other: 0, unreported: 0 };
  for (const { versionEvidence } of items) {
    if (!versionEvidence) continue;
    states[versionEvidence.state]++;
    sources[versionEvidence.source]++;
  }

  return <>
    <div role="status">
      <p>버전 상태 (전체 {items.length}대) · {VERSION_STATES.map(key => `${VERSION_STATE_LABELS[key]} ${states[key]}대`).join(" · ")}</p>
      <p>근거 출처 (전체 {items.length}대) · {VERSION_SOURCES.map(key => `${VERSION_SOURCE_LABELS[key]} ${sources[key]}대`).join(" · ")}</p>
    </div>
    <p>점검 조회 시점에 서버가 마지막으로 수락한 보고를 기준으로 합니다. 선택 당시와 값이 달라질 수 있습니다. 목표가 설정된 경우에만 버전을 비교합니다.</p>
    <p>이 대조로 설치·업데이트 성공이나 접속 허가 여부를 확인할 수 없습니다.</p>
    <label>버전 상태 필터
      <select data-testid="preflight-version-state" value={state} onChange={event => onState(event.target.value as VersionStateFilter)}>
        <option value="all">전체</option>
        {VERSION_STATES.map(key => <option key={key} value={key}>{VERSION_STATE_LABELS[key]}</option>)}
      </select>
    </label>
    <label>근거 출처 필터
      <select data-testid="preflight-version-source" value={source} onChange={event => onSource(event.target.value as VersionSourceFilter)}>
        <option value="all">전체</option>
        {VERSION_SOURCES.map(key => <option key={key} value={key}>{VERSION_SOURCE_LABELS[key]}</option>)}
      </select>
    </label>
  </>;
}

export function PreflightVersionRow({ evidence, status }: {
  evidence: PreflightVersionEvidence;
  status: BulkPreflightItem["status"];
}) {
  const historical = status === "stale" || status === "outage" || status === "suspended";
  return <div data-testid="preflight-version-row" className="rm-preflight-version">
    <dl>
      <dt>보고 버전</dt><dd>{evidence.version ?? "미보고"}</dd>
      <dt>목표 버전</dt><dd>{evidence.target ?? (evidence.source === "unreported" ? "확인 불가" : "미지정")}</dd>
      <dt>버전 상태</dt><dd>{VERSION_STATE_LABELS[evidence.state]}</dd>
      <dt>근거 출처</dt><dd>{VERSION_SOURCE_LABELS[evidence.source]}</dd>
      <dt>서버 수신 시각</dt><dd>{evidence.receivedAt
        ? <PreflightTime value={evidence.receivedAt} localized />
        : "수신 기록 없음"}</dd>
    </dl>
    {historical && evidence.receivedAt && <p>마지막으로 수락된 보고 값입니다. 현재 기기 상태는 확인할 수 없습니다.</p>}
  </div>;
}
