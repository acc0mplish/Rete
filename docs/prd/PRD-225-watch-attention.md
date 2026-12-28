# PRD-225 · 설치본 시도 결과 미확인 기기 누락 방지

#59 #71 조직 콘솔에서 정기 보고가 수락돼도 설치본의 예정 순번과 다르면 시도는 결과 미확인으로 남는다. 기존 ‘후속 점검만’이 이 기기를 숨긴다. 설치본 시도 조회에서만 기존 점검 대상과 함께 최신 시도 checking 및 세 번째 점유 시작 전 만료 기기를 포함한다. 확인 목록은 재실행 권한이 아니다. 서버·자동 재시도·원작업 상태·개인 모드 변경 없음.

- W1 client/src/components/management/batchTriage.ts 단독. export function manualAttemptIds(rows:NonNullable<BatchWatchPage["attempts"]>):ReadonlySet<DeviceId>. 유효한 개별 watchId가 있고 최신 시도 state checking 또는 attempt 3 및 expired인 기기만. filterWatchItems 마지막 선택 인수 manual?:ReadonlySet<DeviceId> 추가. attentionOnly이면 기존 조건 OR manual, 상태와 검색은 항상 교집합. 기존 호출 불변.
- W2 BatchWatch.tsx 단독. 검증된 page.attempts만 W1 호출, 기존 filterWatchItems에 전달. 설치본 시도 화면에서 후속 점검 안내에 결과 미확인과 점유 3회 만료, 재실행 대상 아님을 명시. 기존 전역 필터·시도·세대 교집합 유지. 행별 안내에 checking 우선, 한도 도달이면 수동 대조 안내. 다른 모드·선택·재시도 불변.
- W3 BatchAttempts.tsx 및 AttemptFilters.tsx 단독. 기존 한도·미확인 대수 보존. 요약에 W1 전체 기준 data-testid batch-manual-count ‘수동 대조 N대’와 재실행 금지 안내. 기존 ‘후속 점검 여부는 기존 조건으로 별도 판단’ 문구를 정확한 포함 조건으로 갱신. 기존 KLIC.
- W4 client/tests/management/batchTriage.test.ts 단독 W1. received+checking 및 waiting+3회 만료 포함, 1·2차 만료와 제외·시작·수락·시도 없음, 기존 상태·검색 교집합, 미제공 기존 호출 유지 검증.
- W5 client/tests/management/attemptLimit.test.ts와 attemptFilters.test.ts 단독. 실제 SSR 요약·수동 안내·교집합 설명·원작업과 시도 상태 구분·일반 조회 미노출 검증. 기존 검증 유지.
- W6 integration/management/README.md 단독. 필터 범위·수동 대조·정기 보고와 시도 결과 구분·자동 재실행 금지 설명.
- 메인 임시 OIDC·mTLS 320px에서 다른 순번 수신 뒤 checking 보존, 후속 점검으로 좁힌 상태에서 노출, 재시작 및 세 번째 만료 뒤 2대 수동 대조와 추가 점유 차단 확인. 일반 작업 복원·실행은 미검증.
