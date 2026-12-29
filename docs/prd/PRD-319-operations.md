# PRD-319 기기 상세와 퇴역 이력에서 이전 세대 선택 (#58 #73)
현재 자동 비교 대상은 조회 가능한 이전 세대 중 가장 높은 세대뿐이다. 여러 번 교체한 동일 기기의 이전 등록 기록을 운영자가 직접 골라 대조한다. 추가 요청·저장·등록 변경 금지. 기존 조회 권한과 최근 20건 범위 유지.
B1 core-xhigh는 client/src/components/management/generationOptions.ts 신규 및 client/tests/management/generationOptions.test.ts 신규만. export function generationOptions(generation:number,events:readonly EnrollmentEvent[]):EnrollmentEvent[] 양의 안전 정수인 기준보다 낮은 양의 안전 정수만. 세대별 서버 순서 첫 레코드 보존 후 세대 내림차순. 잘못된 기준은 빈 배열. 원본 불변·누락·중복·역순 시각·잘못된 수 확인.
B2 sol-implement-5는 GenerationComparison.tsx와 generationComparison.css만. 위 함수 활용. 2개 이상일 때만 label '비교할 이전 세대', data-testid="generation-select" 네이티브 select, value 숫자 문자열, option 'N세대'. 기본은 가장 높은 이전 세대. 선택 시 두 번째 카드의 최신 기록만 변경. 현재·퇴역 기준, 경고 및 최신 기록 정의 유지. 기준 또는 events 배열 교체 시 이전 선택 즉시 초기화, 허용 후보 외 표시 금지. KLIC 토큰·좁은 폭 준수.
B3 sol-implement-6는 client/tests/management/generationComparison.test.ts와 retiredComparison.test.ts만. 위 UI의 활성·퇴역 SSR에서 옵션 순서·중복 제거·기본값·0~1개 선택기 없음 확인. 기존 기대 보존.
B3 RED 뒤 B2. 메인 320px 임시 OIDC·기기 재등록·퇴역 대조 및 권한 검증.
검토 반영. 메인이 활성·퇴역 각각 이전 세대 선택 후 기준 변경·events 배열 교체 시 즉시 초기화와 재렌더를 Chrome에서 별도 확인한다.
