# PRD-257 일괄 등록 지연·미확인 대상 선별 (#57 #58)

관리자가 공통 30분 안에 최초 등록과 첫 수신을 확인할 수 없었던 행을 모아 원인을 대조한다. 기존 첫 보고 확인 필요와 구분한다. 입력 전체 집계·대상 순서·명시적 예외 열람·개인 모드·KLIC 스타일 유지. 서버 변경·추가 자동 조회·저장·실제 재시도 없음.

- W1 client/src/components/management/rolloutWindow.ts 단독. 기존 판정과 이유가 어긋나지 않게 공통 함수 export function rolloutAssessment(row:AssetReadRow,start:number):{result:RolloutResult;reason:string|null} 추가. 기존 rolloutResult는 위 결과를 사용. within만 이유 null. late는 등록 자체가 마감 이후인 경우 '등록 기한 초과', 나머지 '첫 수신 기한 초과'. before는 '작업 시작 전 등록'. unknown은 기록 없음·설치 예정·퇴역·최초 등록 아닌 이벤트·기대 세대 미입력/불일치·첫 보고 대기/근거 누락·첫 수신 세대/순번 오류·시각 오류를 한국어로 구분. 기기 식별 정보 포함 금지. parseRolloutStart는 종료가 9999년을 넘으면 null. export type RolloutFilter=RolloutResult|"all"|"review". export function matchesRollout(result:RolloutResult|null, filter:RolloutFilter):boolean, null은 항상 통과. review는 within 외 전부.
- W2 client/src/components/management/RolloutWindow.tsx와 assetBatch.css 단독. filter?:RolloutFilter, onFilter?:(value:RolloutFilter)=>void 추가. 유효한 시작 시각과 onFilter가 있을 때만 KLIC select data-testid asset-batch-window-filter, 값 all/review/within/late/before/unknown. review는 '30분 이내 확인 제외'이고 나머지는 기존 라벨. 전체 요약에 '30분 이내 확인 제외 N대' 추가. 근거 부족이 실제 실패를 뜻하지 않는다고 설명. 320px 너비, 접근 가능 label. 기존 속성 호환.
- W3 client/src/components/management/AssetBatchPanel.tsx 단독. BatchResults에서 W1 판정·W2 필터를 연결하고 기존 필터와 교집합. 시작값 편집마다 시간 필터만 all 복귀, 전체 초기화·새 조회에도 복귀. 예외 패널 key에 시간 조건 반영. 유효한 시각이고 reason이 있는 행만 '시간 대조 사유' dd data-testid asset-batch-window-reason. 기존 미지원·빈 입력 동작 유지.
- W4 client/tests/management/rolloutWindow.test.ts 단독. W1 전체 사유·기한 경계·시간 역전·종료 범위 초과·필터와 입력 불변 테스트. 기존 보존.
- W5 client/tests/management/rolloutWindowView.test.ts 단독. W2 SSR 100대·5대 요약, 필터 옵션·선택·무효 또는 콜백 부재·안내 검증. 기존 보존.
- W6 integration/management/README.md 단독. 시간 선별과 기존 첫 수신 확인 필요 차이·조건 교집합·초기화와 설치 예정 예외 조회 안내. 운영 게이트나 재시도 실행으로 표현하지 않는다.
- 메인 320px 합성 OIDC·mTLS 환경에서 100행과 시각 변경·필터 교집합·무요청·이전 서버 및 권한 검증.

## 검토 반영
W2·W5 유효한 UTC 형식(validTimestamp로 확인)이지만 parseRolloutStart가 종료 범위 초과로 거부하면 '종료 시각이 9999년을 넘습니다.' 오류로 구분하고 기존 aria-describedby 연결 및 SSR 검증을 유지한다. W1·W4 사유 문구는 의미를 검증하고 임의의 동일 문자열 가정을 피한다.
