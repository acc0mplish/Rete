import type { RolloutAction } from "./rolloutAction.ts";
import type { FollowupRow } from "./rolloutFollowup.ts";

const LABELS = {
  evidence: "보고 근거",
  space: "설치 공간",
  platform: "운영체제",
  unknown: "진단 정보",
  architecture: "아키텍처",
  build: "빌드 보고",
} satisfies Record<RolloutAction, string>;

const actions = Object.keys(LABELS) as RolloutAction[];
type Filter = "all" | RolloutAction;

const PLATFORM_GUIDANCE = {
  windows: "Windows 서비스 실행 상태와 사용자 로그인 상태를 확인하세요.",
  macos: "macOS 화면 기록과 입력 제어 권한을 확인하세요.",
  linux: "Linux 그래픽 세션 종류, 화면 캡처와 입력 제어 상태를 각각 확인하세요.",
  unknown: "현장 운영체제를 식별한 뒤 플랫폼 점검 결과를 확인하세요.",
} satisfies Record<FollowupRow["os"], string>;

export function RolloutActionFilter({ rows, value, onChange }: {
  rows: readonly FollowupRow[];
  value: Filter;
  onChange: (value: Filter) => void;
}) {
  const counts = { evidence: 0, space: 0, platform: 0, unknown: 0, architecture: 0, build: 0 };
  let unverified = 0;
  for (const row of rows) {
    if (row.outcome !== "unverified") continue;
    counts[row.action ?? "evidence"]++;
    unverified++;
  }

  return <>
    <p data-testid="rollout-action-summary">
      최초 후보 {rows.length}대 중 확인 불가 {unverified}대 · {actions.map(action =>
        `${LABELS[action]} ${counts[action]}대`).join(" · ")}
    </p>
    <label>확인 불가 조치 필터
      <select data-testid="rollout-action-filter" value={value}
        onChange={event => onChange(event.currentTarget.value as Filter)}>
        <option value="all">전체</option>
        {actions.map(action => <option key={action} value={action}>{LABELS[action]}</option>)}
      </select>
    </label>
  </>;
}

export function RolloutActionRow({ row }: { row: FollowupRow }) {
  if (row.outcome !== "unverified") return null;
  const action = row.action ?? "evidence";
  const guidance = {
    evidence: "기기의 등록 세대와 새 점검 보고의 서버 수신 시각을 확인하세요.",
    space: "설치 위치의 여유 공간을 확인하고 부족하면 확보하세요.",
    platform: PLATFORM_GUIDANCE[row.os],
    unknown: "현장 진단에서 누락되거나 확인할 수 없었던 점검 항목을 확인하세요.",
    architecture: "기기와 보고 도구의 아키텍처(x64 또는 arm64)를 확인하세요.",
    build: "현재 설치된 데스크톱 빌드 버전과 새 보고의 버전을 대조하세요.",
  } satisfies Record<RolloutAction, string>;

  return <>
    <dt>확인 조치</dt>
    <dd data-testid="rollout-action-row">{LABELS[action]} · {guidance[action]}</dd>
  </>;
}
