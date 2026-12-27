# PRD-31 · 보고 지연 후 연속 수신 근거

#72·#59·#62·#64. 실제 관리자가 기기 상세에서 마지막 보고 지연 뒤 첫 수신과 연속 2회 수신을 구분한다. 서버 수락 시각 기준의 보고 간격 회복 근거만 제공한다. 장애 종료·원인 해소·정책 성공으로 처리하지 않는다. 기존 사업장 확인·담당·목록 집계와 개인 모드 유지.

## 계약

관리자 상세 GET의 device에만 선택적 reportRecovery:{phase,previousAt,firstAt,confirmedAt} 추가. phase는 observing 또는 confirmed. 세 시각은 UTC ISO 밀리초 정규 문자열이며 confirmedAt만 observing일 때 null이다. previousAt은 지연 전 마지막 수신, firstAt은 그보다 180000ms 초과 후 처음 수락한 보고다. 첫 수락 시 observing. 다음 수락이 firstAt보다 0~180000ms 뒤면 confirmed와 해당 confirmedAt을 기록한다. 이후 정상 보고로 확인 시각을 갱신하지 않는다. 새 지연 간격이면 최신 근거로 교체한다. 수락 순번은 증가해야 하며 건너뛰기는 허용한다. 같은 시각의 별도 수락도 유효하다. 시간 역전은 근거를 초기화한다.

- 최초 배포 이후 같은 결속에서 관측한 보고부터 기준선을 만든다. 기존 보고로 소급 추정하지 않는다. 이동·교체·퇴역, 수신 정지/재개, 수집 장애 시작/해제 경계를 넘겨 연결하지 않는다. 수집 장애 중에는 근거를 만들지 않는다. 동일 조건 재시작은 보존한다. site_review_outage.generation과 report_control.revision 및 assignment.binding을 활용한다. 보고 거절·중복·역순은 무변경. 저장 실패는 기존 보고 전체와 함께 롤백한다.
- 관리자 상세에 현재 결속·순번·시각과 일치하며 보고 상태 normal, 정지 아님, 수집 장애 없음, 마지막 수신이 서버 현재 시각보다 미래가 아닌 경우만 제공한다. 조건 불충족 시 필드 자체를 생략한다. 조회로 기록을 만들지 않는다. 최신 한 건만 보관, 별도 등록 정보·인증서·사용자 내용 금지. 최근 20건을 넘어도 같은 지연의 근거 유지. 전체 감사 내보내기는 별도다.

## 작업 분배

- W1 GH-101 integration/management/{registry.mjs,registry/report-recovery.mjs}. 기존 보고와 같은 SQLite 트랜잭션에서 저장·상세 조회 및 초기화 구현. 테이블 이름 report_recovery. 세대·정지·장애 불일치 시 이전 증거 재사용 금지. 기존 수락·선택 필드와 원자성 보존. 테스트는 W4 담당.
- W2 GH-101 client/management/{inventory.ts,reportRecovery.ts,reportRecovery.test.ts}. getDevice에서 선택 응답 검증. 기존 응답 호환, 필드 정확성·시각·단계·경계·정상 보고·정지/장애 없음·관리자 reportControl 존재 및 lastReportAt 기준 확인. observing이면 firstAt=lastReportAt, confirmed이면 confirmedAt<=lastReportAt. 브라우저 시계로 만료를 추정하지 않는다. 오류는 기존 권한 확인 후 unavailable. 검증 테스트.
- W3 GH-100 client/src/components/management/{contracts.ts,DeviceDetail.tsx,detail.css,ReportRecoveryEvidence.tsx}, client/tests/management/reportRecoveryEvidence.test.ts. ReportRecovery 및 DeviceRecord.reportRecovery?:ReportRecovery 계약. 상세 최근 보고 옆 data-testid report-recovery. '보고 지연 후 첫 수신' 또는 '보고 지연 후 연속 2회 수신', 지연 전·첫 수신·두 번째 수신 시각, 180초 기준과 원인 해소·종료 미확인 설명. 관리자 reportControl 없는 경우·누락·정지·장애·비정상 상태에서는 숨김. 기존 개인·미리보기 변경 없음. KLIC 토큰, 390px, 한국어 접근성 및 렌더 테스트.
- W4 GH-101 integration/management/report-recovery.test.mjs. 독립 Node 실제 registry 및 SQLite 합성 테스트. Date 테스트 시계로 경계 180000/180001, 역전, 재지연, 20건 초과, 재시작·교체·이동·퇴역, 정지 재개·장애 전환, 권한, 중복/순번 누락, 저장 실패 롤백 확인. 내부 테이블 열에 의존하지 않으며 필요 시 report_recovery 테이블 쓰기 거부 트리거로 실패 유도. 제품 코드 수정 금지.

메인이 양쪽 결과를 합쳐 OIDC·mTLS 및 좁은 화면 수용 시험을 수행한다. GH-100을 먼저 합치며 필드 생략 시 기존 화면을 유지한다.

## 검토 반영

W1·W4. 동일 DB의 다른 registry가 장애 설정을 바꿀 수 있다. 보고 쓰기·상세 읽기 트랜잭션 안에서 site_review_outage.active와 generation을 함께 확인한다. 현 DB 장애 중이거나 시작 시 설정과 현재 활성 상태 불일치 시 생성·노출 금지. 저장한 근거는 현재 장애 세대와 같아야 하며, 장애 해제 후에는 새 기준선부터 시작한다. 두 registry를 함께 열어 장애 시작·해제 전후 교차 보고와 조회를 검증한다.
