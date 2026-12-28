# PRD-159 · 보고 지연 후 수신 조회에서 수집 장애 구분 (#101, #72, #59, #61)

현재 조직 관리자가 사업장 수집 장애 중 그룹의 지연 후 수신 근거를 조회하면 빈 목록과 0대가 보여 기기 문제나 장애 종료로 오인할 수 있다. 격리 통합 콘솔의 기존 관리자 전용 조회에 동일 시점의 사업장 수집 장애 설정을 선택적으로 포함한다. 개인 모드, 보고 수신·복구 계산, 권한·작업·통지 변경 없음.

- GET /group-recoveries 기존 쿼리에 collection=1 단일 선택값만 추가. 미지정 시 응답 바이트 구조 유지. 기존 인증·관리자·사업장·그룹 검증 우선. 요청한 경우에만 collectionOutage 필드를 반환한다. 해당 서버의 사업장 수집 장애 설정 없음은 null, 설정 있음은 {lastConfirmedAt:string|null}만. 다른 사업장·라벨·기기 존재 여부·원인 미노출. 필터에 맞는 기기가 없어도 동일한 사업장 장애 설정을 반환한다. 장애 중에는 항상 counts 두 값 0과 items 빈 배열. 그룹 부재는 기존 404.
- GroupRecoveriesQuery에 includeCollection?:true, GroupRecoveriesPage에 collectionOutage?:{readonly lastConfirmedAt:string|null}|null. includeCollection은 요청 전용으로 응답에 포함 금지. 어댑터는 요청과 정확히 일치한 키만 허용하며 필드 누락·과다, 잘못된 timestamp, asOf 이후 lastConfirmedAt, 장애와 충돌하는 건수·행은 거부한다. 자동 재시도 없음.
- 그룹 수동 조회 및 기기 다시 조회에서 항상 요청. 장애 시 결과 대신 사업장 ID·조회 기준·마지막 수집 확인 시각(KST, null은 미확인)과 장애 설정 때문에 판단을 보류한다는 안내, 수집 상태 확인 후 다시 조회 안내. 0대·개별 미보고·장애 종료·기기 존재 단정 금지. 평상시에도 연속 2회 수신은 원인 해소·종료를 증명하지 않는다. null을 정상 보장으로 표시하지 않는다. 기존 폼 초기화·요청 경합·권한 오류 유지.
- 병렬 소유권
  - W1 integration/management/registry/group-recoveries.mjs 서버만. 기존 outages Map 사용.
  - W2 client/management/groupRecoveries.ts 쿼리 빌더와 엄격한 검증. invalid flags를 거부.
  - W3 client/src/components/management/GroupRecoveries.tsx 쿼리·화면. data-testid="group-recovery-outage". 기존 ReceiptTime, KLIC 스타일 재사용. readGroupRecoveries에서도 필드 유무와 요청 일치 확인.
  - W4 integration/management/group-recoveries.test.mjs 서버 통합 사례. 기존 fixture로 정상·장애·미확인·필터·범위·중복·이전 계약 검증.
  - W5 client/management/groupRecoveries.test.ts 쿼리·엄격 검증 및 어댑터 경계.
  - W6 client/tests/management/groupRecoveries.test.ts 기존 SSR 및 read 검증 확장. 두 시간 상태·0대 미노출·누락·평시 주의 문구.
  - D1 client/src/components/management/contracts.ts 지정 타입 2개만. D2 integration/management/tests/OUTAGE.md 실행 안내.
- 메인이 정상 수신, 장애 설정 유무·시각별 합성 HTTPS/OIDC 검증, 타입·단위·독립 검토 2건과 통합 후 재검증을 수행한다.
