# PRD-297 정책 미리보기 근거와 감사 건수 일치 (#65 #64 #72)
조직 관리자는 같은 요청에서 신뢰 가능한 기기 보고만 초안과 비교한다. 사업장 수집 장애 중에는 해당 기기의 로컬·유효값을 미확인으로 두고 비교에 쓰인 기기만 감사 건수에 포함한다. 조직 또는 사용 이력 불일치는 미리보기 전체를 중단한다. 발행·실제 집행·개인 설정·API 형식은 변경하지 않는다.
- W1 integration/management/registry.mjs만. createPreviewTargets를 ./registry/policy-preview-targets.mjs에서 가져와 기존 findPreviewTargets 선언 뒤 createPreviewTargets({db,findPreviewTargets,inScope,assignments,checkActiveBinding,outages}) 1회 초기화. 반환 함수 readPreviewTargets(ids,access,includeObservation)를 previewPolicy 내부 기존 ids 콜백 대신 호출. previewPolicy는 현재처럼 admin, 요청 정규성 검증 후에만 콜백 실행. 기존 트랜잭션, 응답과 감사 유지. 기존 다른 조회 변경 금지.
- W2 integration/management/registry/policy-preview-targets.mjs 신규만. 위 함수 구현. 기존 ids 콜백의 Map, editVersion, 그룹, 조회 시각과 policyObservationEligible 유지. 범위 내 전체 대상이 없으면 404 not-found 우선. 전체 대상 있으면 관측 요청 유무와 무관하게 각각 기존 checkActiveBinding(saved) 확인. 관측 요청일 때만 사업장별 site_review_outage.active를 현재 DB에서 확인(준비문 재사용, 동일 사업장은 요청 내 1회). 누락·0/1 외 503 unavailable. 설정 장애 또는 DB 활성 장애면 observationEligible=false. 기존 보류·정지·지연 제외 유지.
- W3 integration/management/policy-preview-binding.test.mjs 신규만. 임시 registry 통합. 조직 변경·누락, 두 번째 기기의 사용 이력 누락, 두 모드에서 전체 503·감사 불변 및 복구. viewer·잘못된 요청·대상 누락 우선순위.
- W4 integration/management/policy-preview-outage.test.mjs 신규만. 임시 2개 사업장 최신 보고, 한 사업장 장애 전환·해제, 설정 우선, DB 행 누락·잘못된 값에 대한 503과 감사 불변. 일반 모드는 장애 표 미참조·관측 미노출. 관측 수와 요청 대상 수 대조.
- W5 integration/management/policy-preview.test.mjs만. 기존 fixture로 같은 그룹·기기 예외가 있는 복합 초안에서 수집 장애 시 초안과 충돌·우선순위 유지, 로컬 거부·유효값만 미확인, 복구 후 새 조회에서 같은 보고 확인. 보고 데이터·할당 불변.
- W6 integration/management/README.md만. 정책 미리보기에서 장애, 조직·인증서 사용 이력 오류, 감사 대상 수와 관측 수, 발행과 차이 간결히 설명.
W3·4·5 테스트 먼저. 메인 assertion RED 및 기존 제품 해시 검증 후 제품 병렬 작업. 임시 OIDC·mTLS 320px에서 거부 우선순위·장애·감사 및 오류 복구 검증. 정책 발행·세션 종료·독립 감사 보관은 별도다.
