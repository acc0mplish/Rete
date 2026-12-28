# PRD-209 · 그룹 설치 점검에서 지연과 수집 장애 구분

#72 #66 #59 · 현장 점검 근거가 없는 이유를 사업장·그룹 전체에서 좁힌다. 결과 20행 밖의 대상도 찾는다. 수집 장애를 개별 기기 고장으로 단정하지 않는다. 관리자 읽기 전용, 알림·설치·복구 실행과 개인 모드 변경 없음.

- GET group-preflight 선택 쿼리 gap=suspended|outage|never|stale|missing. 순서대로 보고 정지·사업장 수집 장애·최초 미보고·보고 지연 또는 미래 시각·최신 점검 누락. 기존 projectPreflight 상태를 사용한다. 미지정 시 기존 응답 불변, 지정 시에만 최상위 gap 에코. 기기 ID·OS와 함께 적용한 뒤 total·counts를 계산하고 기존 reason, ID 정렬 및 20대 상한 적용. 사유가 evidence 이외라면 해당 행은 비어도 조건 범위 total 유지. 승인·사업장·그룹 존재 검사를 기존 os처럼 우선 처리하고 빈 값·중복·그 외 gap은 400.
- W1 integration/management/registry/group-preflight.mjs 단독. 위 서버 계약. DB·HTTP·기존 경로 보존.
- W2 client/src/components/management/contracts.ts 및 client/management/groupPreflight.ts. GroupPreflightQuery.gap?: "suspended"|"outage"|"never"|"stale"|"missing". 경로 마지막 gap, 명시 undefined/null 및 잘못된 값 거부. 응답 키·에코·행별 상태와 기존 검증 유지. gap 있으면 counts.evidence===total, 다른 수치 0. never는 os unknown, stale·missing은 알려진 OS만 가능하므로 모순되는 os와 양수 total 거부. 0대 교집합 허용.
- W3 client/src/components/management/GroupPreflight.tsx 단독. KLIC 기존 form에 group-preflight-gap select 기본 빈 값 생략. 조회 결과에 적용된 근거 조건 data-testid group-preflight-applied-gap 표시, OS·ID·근거 교집합과 사유 적용 전 기준 안내. stale 시각 이상 포함. 사유는 독립. follow 시 OS·사유와 함께 gap 초기화. 편집 시 요청 취소·이전 결과 폐기, 수동 조회, readGroupPreflight echo 확인. 기존 접근 오류·새 요청 격리 유지.
- W4 integration/management/group-preflight.test.mjs와 integration/management/README.md. 권한·오류·유효 5종·20대 밖·시각·그룹·OS·사유·미지정·정지 우선·수집 장애 검증 및 사용법.
- W5 client/management/groupPreflight.test.ts 단독. W2 쿼리·요청·응답·행 및 숨겨진 집계 모순, 기존 형식과 빈 교집합 검증.
- W6 client/tests/management/groupPreflight.test.ts 단독. 실제 결과 렌더와 readGroupPreflight echo·오류·이전 응답 격리, 기존 형식 확인.
- 메인 320px 임시 OIDC·mTLS와 합성 시계로 지연·최신 근거·조회자와 재조회 경계를 검증한다.
