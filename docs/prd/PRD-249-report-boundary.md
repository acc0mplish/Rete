# PRD-249 기기 인증 보고와 기능 이력 근거 구분 (#56 #59 #60)

조직용 기기 인증서로 수신하는 일반 보고에도 기존 보고 점유·준비 요청과 같은 브라우저 자격 정보 분리 기준을 적용한다. 관리자가 관측한 기능 상태 차이에 순번 공백이 있을 때 중간 상태는 알 수 없음을 표시한다. 새로고침 중 과거 이력을 최신으로 보이지 않는다. 기존 개인 모드·프로토콜·인증서 설정·저장 구조 유지. 일반 작업 실행·운영 인증서 교체·실제 OS 권한 변경은 다루지 않는다.

- W1 integration/management/server.mjs 단독. reportRoutes에서 일반 reports POST도 Cookie, Authorization, Origin 헤더가 하나라도 있으면 동일한 403 forbidden으로 본문을 읽기 전에 거부. 기존 명령·라우트·쿼리·mTLS·요청 크기 검사와 정상 보고 응답 계약 유지. 새 로그 금지.
- W2 integration/management/server.test.mjs 단독. 실제 합성 mTLS에서 일반 reports POST의 세 헤더 각각·빈 값·조합 차단과 registry 미호출, 정상 보고 성공 검증. 기존 테스트 유지.
- W3 client/src/components/management/{FeatureHistory,DeviceDetail}.tsx 단독. 새로고침 중 FeatureHistory 숨김. 기존 관측 비교 규칙과 문구 유지. 각 모듈의 비교 가능한 쌍 중 순번 차가 2 이상인 쌍이 있으면 dl에 '순번 공백'과 data-testid="feature-history-gaps"인 dd 추가. '비교한 N쌍에서 중간 보고를 확인할 수 없습니다.' N은 공백이 있는 비교 쌍 수. 최근 관측 변경에도 이전 보고 순번과 이후 순번을 함께 확인할 수 있도록 기존 이후 보고 문구 앞에 '이전 보고 순번 N · ' 추가. 기존 KLIC 스타일, 시간 역전 제외 유지.
- W4 client/tests/management/featureHistory.test.ts 단독. SSR에서 여러 공백, 모듈별 누락·시각 역전 제외, 연속 보고, 변경 전후 순번·새로고침 숨김 검증. 기존 검증 보존.
- W5 integration/management/README.md 단독. 인증서 기반 보고의 세 헤더 금지와 관리자 기능 이력의 순번 공백 의미, 실제 권한을 단정하지 않는다는 운영 안내를 기존 관련 절에 반영한다.
- 메인. 신규 등록·미보고·합성 권한 사유 전환, 이전 세대·중복·역순·비허용 본문 및 헤더 거부가 최신 상태를 보존하는지 합성 OIDC/mTLS와 320px Chrome에서 확인한다. 실제 기기 권한은 변경하지 않는다.
