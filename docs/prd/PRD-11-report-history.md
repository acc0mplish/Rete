# PRD-11 · 설치본의 최근 보고 이력

[#59](https://github.com/acc0mplish/Rete/issues/59) · [#62](https://github.com/acc0mplish/Rete/issues/62) · [#72](https://github.com/acc0mplish/Rete/issues/72)

## 사용자 흐름

사업장 담당자는 설치본 상세에서 최근에 어떤 보고가 실제 수락됐는지 확인한다. 수집 장애나 재접속 시 마지막 상태와 수신 간격을 추적한다. PRD-5의 개별 HTTPS 통합 서비스만 변경하며 개인 모드, 등록 절차, 상태 보고 요청 본문, 명령 처리와 연결 프로토콜을 유지한다. 이력은 장애의 원인이나 작업 실행을 단정하지 않는다.

- report가 수락되면 마지막 관측 갱신과 동일한 SQLite 트랜잭션에서 현재 assignment.binding, sequence, received_at, os, version을 기록하고 결속별 최근 20개만 남긴다. 수신 시각은 서버가 한 번 생성한다. 정렬은 순번 내림차순이다. 저장 실패 시 순번·최신 관측·이력 모두 롤백한다. 중복·역순·잘못된 세대·미승인 인증서는 흔적을 남기지 않는다.
- 이전 DB 마이그레이션에서는 귀속이 입증된 활성 설치본의 마지막 수신 1건만 초기 이력으로 복원한다. 이전 버전이 마지막 관측만 갱신하고 재시작한 경우 최신 순번 한 건을 보완하며 누락된 순번의 보고 내용은 추정해 만들지 않는다. 사업장 이동·퇴역·재등록 시 이전 결속의 이력은 트리거로 지우며, 이전 사업장으로 되돌아가도 부활하지 않는다.
- 기존 상세 응답에만 device.recentReports 배열을 추가한다. 원소는 {sequence, receivedAt, os, version} 네 값이다. 현재 권한 범위의 관리자와 조회자만 볼 수 있다. 관리자 분류 이력 history와 분리한다. 목록, 로그, URL, 브라우저 저장소에 이력을 복제하지 않는다. 보고하지 않은 기기는 빈 배열이다. 미리보기와 하위 호환을 위해 선택 필드로 두고 누락 시 새 섹션을 숨긴다.
- 상세 화면의 '최근 상태 보고'에는 서버 수신 시각, 순번, OS, 보고 버전을 표시한다. 최근 3개는 기본 노출하고 나머지는 펼쳐 본다. 빈 목록, 최신 20건 한도, 순번 차이가 반드시 전송 장애를 뜻하지 않는 점을 구분한다. 실시간 상태나 실제 설치 바이너리 버전으로 단정하지 않는다. 화면 폭 390px과 긴 버전 문자열에서 레이아웃을 검증한다. KLIC 계층을 유지한다.
- W1 GH-101 integration/management/registry.mjs 및 registry/reports.mjs 구현. W2 GH-101 integration/management/reports.test.mjs 단위 검증. W3 GH-100 client/src/components/management/{contracts.ts,DeviceDetail.tsx,detail.css} 및 client/tests/management/detail.test.ts 렌더 검증. W4 GH-101 integration/management/tests/acceptance/reports.py에서 기본 setup.py 서버의 실제 mTLS 보고·OIDC 조회·중복 거부·사업장 차단·모바일 확인. data-testid는 recent-reports, report-entry, toggle-reports이다.

## 검토 반영

- 이력 테이블 이름은 report_history다. 이전 결속과 유효 관측이 모두 확인된 경우만 이관한다. sequence만 남은 행의 관측을 복원하지 않는다. W2는 귀속 불명 자료, 구버전 재기동, A→B→A, 퇴역·재등록, 21건 이후 최신 20건 유지, INSERT 실패와 정리 DELETE 실패를 각각 주입해 전체 관측·순번·기존 20건 불변과 같은 순번 재수락·재기동 후 중복 없음을 확인한다.
- recentReports가 있으면 기존 history는 관리자 분류 변경 이력만 표시한다. 조회자에게 상충하는 보고 이력 권한 부족을 표시하지 않는다. recentReports 누락 시 기존 동작을 유지한다. 3건 이하면 토글을 숨긴다. 동일 기기 갱신은 펼침을 유지하고 다른 기기와 재진입은 초기화한다.
- W4는 최소 4건 수락, 기본 3건·펼침·접힘, 중복 거부 뒤 이력 불변, 조회자 허용·다른 사업장 404, 390px에서 128자 버전 가로 넘침 없음을 확인한다.
