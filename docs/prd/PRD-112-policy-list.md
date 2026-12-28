# PRD-112 관리 목록의 정책 보고 변화 검색 (#65 #71 #61 #101)
관리자가 전체 목록과 기존 필터 안에서 터미널·클립보드 정책 보고 버전 하락, 동일 버전 유효값 변경, 비교 불가 기기를 찾아 상세 이력을 확인한다. 기존 개인·조회자·미리보기·서비스 경로와 조회 권한 및 정책 적용은 변경하지 않는다.
- 기존 관리자 GET clients?policyReport=<module>:<condition> 확장. terminal 또는 clipboard.text-image에 :lower, :changed, :incomparable 3개씩 추가. 기존 결과 포맷과 planned=0, page/row.policyReport 일치, 선택·상태 집계·필터 교집합 유지. 관측 원문·버전·순번은 목록에 노출하지 않는다. 일반·사용자 토큰·서비스 API에 확장 금지.
- PRD-109/111과 동일하게 현재 결속의 최신 두 수락 보고만 대조한다. 현재 활성·사업장 허용·수신 정상·비정지·장애 없음·미래 수신 아님, 연속 순번, 시각 비역행, 두 보고에 해당 모듈 관측이 모두 존재해야 비교 가능. 그 외 incomparable(미보고·한 건·누락·비적격·시간 역전 포함). lower는 최신 정책 version이 직전보다 작음. changed는 동일 버전 effective 변경. 상향·동일 유효값은 두 조건에 해당 없음. 현재 정책값 unknown과 비교 불가는 구분. 누락을 과거로 보충하지 않는다. 손상된 비NULL 데이터·적격 현재 순번/수신 시각과 최신 근거 불일치는 503. 최신 SQL NULL 이행 예외는 incomparable.
- W1 integration/management/registry.mjs 및 registry/{policy-filter.mjs,page.mjs,reports.mjs,policy-changes.mjs}. 기존 상세 무결성 검사 재사용. 사전 필터 대상 일괄 조회, 기기별 반복 SQL·전체 이력 무제한 로딩 금지. 커서는 현재 시각 적격성 재검사와 기존 snapshot 결속 유지. 같은 밀리초에 수락한 새 보고로 대상 결과가 동일해도 일치 행 근거 순번 변경 시 커서 거부. 기본 쿼리·권한 경로 유지.
- W2 integration/management/policy-changes.test.mjs 및 integration/management/README.md. 모듈별 판정·누락·비적격·시간·권한·교체·이행·손상·복합 필터·페이지와 커서 회귀, 사용법.
- W3 client/src/components/management/{contracts.ts,filterLabels.ts,PolicyReportFilter.tsx}, 필요시 client/management/inventory.ts, client/management/policyFilter.test.ts. 위 6개 값과 한글 라벨, 기존 선택 대조, 변경 기준과 비교 불가 안내·미확인 구분. 기존 경로와 선택 전송 회귀.
- W4 client/src/components/management/{device-guidance.ts,DeviceGuidance.tsx}, client/tests/management/policyChanges.test.ts. 신규 판정 행별 모듈·조건 한국어 표시와 다음 점검 안내. 기존 우선순위 유지, 상세 직접 입력·값 없는 상태에서 추측 금지. 표시 라벨은 W3 POLICY_REPORT_LABELS 재사용 가능. 기존 테스트 유지 및 SSR·우선순위 회귀.
- 메인 합성 OIDC·mTLS Chrome 320px, 전체 결과 선택과 상세·조회자·기본 호환 검증. 등록·발행·실행 없음.

## 검토 반영
- lower는 유효값이 같아도 하락이면 해당한다. 상향 또는 동일 버전·동일 유효값이면 두 변경 조건 모두 해당하지 않는다.
- W1·W2 적격 후보의 최신 2개 이력만 조회·검증. 3번째 이전 손상·비적격은 해당 목록 검색을 막지 않는다. 현재 report_policy_observation이 존재하면 원문 전체와 순번·양 모듈을 검증한다. 미지원 키·순번 불일치 등 손상은 503. 기존 상세·미리보기·서비스 경로 유지. 손상별 회귀 추가.
- W3 client/tests/management/policyFilter.test.ts 추가 소유. 14개 옵션과 SSR·조회자 비노출·전체 선택 확인. 조건 라벨은 '버전 하락', '동일 버전 유효값 변경', '비교 불가' 포함. W4와 모듈 표시 일치.
