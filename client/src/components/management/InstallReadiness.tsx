import { useId, useState } from "react";
import type { RecoveryAction, RecoveryRow } from "../../../management/preflightRecovery.ts";
import { OS_LABELS } from "./contracts.ts";
import { PreflightTime } from "./PreflightVersions.tsx";
import { REASONS } from "./RolloutRows.tsx";
import "./installReadiness.css";

const PAGE_SIZE = 10;
const ACTIONS = {
  evidence: "보고 수집 상태와 새 설치 전 점검 보고의 수신 여부를 확인하세요.",
  space: "설치 위치의 여유 공간을 확인하고 필요한 공간을 확보하세요.",
  windows: "서비스와 트레이 실행 상태, 사용자 로그인 상태를 확인하세요.",
  macos: "화면 기록과 입력 제어 권한 및 재실행 필요 여부를 확인하세요.",
  linux: "그래픽 세션, 화면 캡처와 입력 제어 상태를 확인하세요.",
  unknown: "보고에서 확인되지 않은 공간 또는 플랫폼 항목을 현장에서 확인하세요.",
  architecture: "기기와 보고 도구의 아키텍처(x64 또는 arm64)를 확인하세요.",
  target: "이 플랫폼의 목표 버전 설정을 확인하세요.",
  build: "설치 점검과 데스크톱 빌드 보고를 대조하세요.",
} satisfies Record<RecoveryAction, string>;

export function InstallReadiness({ rows, asOf, refreshed = false }: {
  rows: readonly RecoveryRow[];
  asOf: string;
  refreshed?: boolean;
}) {
  const heading = useId();
  const [limit, setLimit] = useState(PAGE_SIZE);

  return <section className="rm-install-readiness rm-rollout-rows" aria-labelledby={heading}
    data-testid="install-readiness">
    <h4 id={heading}>{refreshed ? "기기별 재점검 결과" : "기기별 설치 점검"}</h4>
    <p>기준 시각 <PreflightTime value={asOf} localized /></p>
    <p>기본 연결 관련 항목은 공간과 플랫폼 보고를 기준으로 검토합니다. 선택 기능의 드라이버 상태는 이 보고에서 확인할 수 없습니다.</p>
    <p>조치 후 새 보고를 확인하세요. 시험군 구성은 최초 조회를 기준으로 유지됩니다.</p>
    <ul className="rm-rollout-rows__list" aria-label="기기별 설치 점검">
      {rows.slice(0, limit).map(row => <li key={row.id} data-testid="install-readiness-row" data-device-id={row.id}>
        <dl>
          <dt>기기 ID</dt><dd><code>{row.id}</code></dd>
          <dt>기준 등록 세대</dt><dd>{row.generation}</dd>
          {row.kind === "unverified" ? <>
            <dt>현재 결과</dt><dd>같은 등록 세대의 보고 확인 불가</dd>
          </> : <>
            <dt>운영체제</dt><dd>{OS_LABELS[row.os]}</dd>
            <dt>현재 시험군 조건</dt><dd>{row.reason === null ? "후보 조건 충족" : REASONS[row.reason]}</dd>
            {row.actions.length > 0 && <>
              <dt>확인 순서</dt><dd><ol className="rm-install-readiness__actions">
                {row.actions.map(action => <li key={action}>{ACTIONS[action]}</li>)}
              </ol></dd>
            </>}
          </>}
        </dl>
      </li>)}
    </ul>
    {limit < rows.length && <button type="button" onClick={() => setLimit(value => value + PAGE_SIZE)}>더 보기</button>}
  </section>;
}
