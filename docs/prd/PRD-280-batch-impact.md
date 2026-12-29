# PRD-280 일괄 보고 확인 결과와 현재 장애 대조 (#71 #72)
운영자가 원작업 상태와 현재 보고 상태 조합별 기기 수를 보고 한 번에 해당 목록을 연다. 수신·장애를 원격 작업 성공이나 복구로 해석하지 않는다. 필터는 로컬에서만 처리하고 재확인을 자동 선택하지 않는다. 관리 콘솔만 변경한다.
- W1 client/src/components/management/batchTriage.ts만. export function batchImpact(page: BatchWatchPage) 반환 readonly {state: BatchWatchItem["state"],status: BatchDeviceDetail["status"],count:number}[] | null. followUpCounts로 불완전·중복·순서 불일치 거부. 각 기기 원작업 상태와 현재 상태 조합별 합계, 최초 등장 순서, 입력 불변, 필터 무관.
- W2 같은 폴더 BatchWatch.tsx와 신규 BatchImpact.tsx만. BatchWatchResults 기존 후속 요약 아래에 유효한 followUp일 때만(빌드·버전 포함) batchImpact(page)를 사용. labels와 statusLabels 재사용. data-testid=batch-impact, 제목 '원작업과 현재 보고 상태 대조', '전체 대상' N대, '다른 필터는 유지' 안내와 작업 성공·복구 추정 금지 명시. 조합별 org-button data-testid=batch-impact-pair, '원작업 {라벨} · 현재 {라벨} · N대' 및 aria-pressed. 전체 조합 버튼 data-testid=batch-impact-all. 바깥 class rm-batch-impact. 클릭 시 기존 원작업 select와 현재 상태 select 동시 적용·전체 시 둘 다 all. changeFilter와 setStatusSelection 사용해 상세·재확인 선택을 초기화하되 검색·후속 점검만·시각 조건 유지. 기존 오류·재조회 처리 보존. 원시 상태값 노출 금지.
- W3 client/tests/management/batchFollowUp.test.ts만. 기존 SSR로 후속 대조 전체 합계, 그룹화, 원작업과 현재 상태 구분, 기본 전체 선택, 일반/시도/잘못된 응답에 미표시 검증. 신규 함수 직접 import 금지. 기존 테스트 유지.
- W4 client/src/components/management/batchWatch.css만. .rm-batch-impact 안에 KLIC 토큰, 버튼 줄바꿈·선택·키보드 초점, 320px 대응.
- W5 client/tests/management/batchImpact.test.ts 신규만. W1 직접 검사. 20대, 조합별 합계, 수집 장애와 미보고, 시도 및 일반, 불완전·중복·순서, 입력 스냅샷 불변.
- W6 integration/management/README.md만. 조합 대조 사용과 초기화·유지 범위, 실제 작업과 차이 기록.
단계 A W3 fixture만. 원본 실패 및 해시 확인 후 단계 B 나머지 배정. 메인 320px 임시 OIDC에서 조합 전환·기존 선택 해제·외부 요청 없음 확인. 독립 검토 후 통합.
