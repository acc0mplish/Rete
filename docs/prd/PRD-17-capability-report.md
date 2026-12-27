# PRD-17 · 등록 기기의 기능별 제한 사유

#59·#60·#62 개발용 관리 서버와 조직 웹 콘솔. 현재 report.mjs는 별도 보고 도구다. 설치된 앱의 실제 빌드·권한을 자동 확인했다고 주장하지 않는다. 개인 설치본, 로그인, 등록 절차와 원격 실행 권한을 변경하지 않는다.

- 기존 mTLS 보고의 선택 필드 features는 정확히 {profile,modules}다. profile은 full, controller, agent 중 하나다. modules는 terminal, clipboard.text-image, core.host 중 하나 이상을 키로 갖는 객체다. 값은 available, not-included, policy-blocked, permission-required, not-applicable 중 하나다. controller의 core.host는 생략하거나 not-applicable만 허용한다. 그 외 not-applicable은 거부한다. 빈 객체, null, 배열, 기타 속성, 자유 문자열을 400 invalid-report로 거부한다. 미보고는 추론하지 않는다.
- W1 GH-101 integration/management/registry/validation.mjs 및 registry/features.mjs와 features.test.mjs. validateReport가 위 사양을 검증한다. features.mjs는 validFeatures(value) boolean, projectFeatures(features,receivedAt)를 내보낸다. 후자는 {profile:{kind:'observed',value:profile,observedAt:receivedAt},capabilities:[{id,label,available,reportedStatus}]}를 반환한다. 기능은 보고한 것만 위 순서대로, label은 터미널, 텍스트·이미지 클립보드, 호스트 기능이다. reportedStatus는 원본 열거값. available은 {kind:'observed',value:status==='available',observedAt:receivedAt}이다. 없는 스냅샷은 W2가 기존 미수집 표현으로 처리한다.
- W2 GH-101 integration/management/registry.mjs 및 registry/feature-store.mjs와 feature-store.test.mjs. W1과 위 계약 사용. SQLite에 현재 binding·sequence별 최신 스냅샷만 보관한다. 승인된 보고와 동일 트랜잭션, 이전 순번·권한 오류는 보존, 다음 수락 보고가 features를 생략하면 삭제. 재시작은 유지하고 결속 교체·이동·삭제 때 정리한다. 활성 결속과 순번이 일치하는 상세만 projectFeatures로 표시한다. 목록·최근 보고·기타 DTO 불변. 회귀 검사 포함.
- W3 GH-101 integration/management/report.mjs, report.test.mjs, README.md. 명시적으로 보고 설정에 features가 있을 때만 W1 validFeatures로 검증한 고정 복사본을 전송한다. 잘못된 설정은 상태 저장 전에 차단하고 기본 본문 그대로 유지한다. 시험 데이터 출처·제약을 설명한다.
- W4 GH-100 client/src/components/management/{contracts.ts,DeviceDetail.tsx,detail.css}와 client/tests/management/detail.test.ts. reportedStatus 선택 필드를 추가한다. 상세에서 프로필과 기능별 사용 가능으로 보고됨, 빌드 미포함, 정책 차단, 현장 권한 필요, 해당 없음 문구를 구분한다. KLIC 계층, 수신 시각, 이전 보고·수집 장애 안내, 기존 미보고·미리보기 유지. 제어 전용 호스트는 경고로 취급하지 않는다. 보고는 실행 승인과 무관함을 명시한다. data-testid="reported-features" 섹션과 data-feature-id를 제공한다.
- W5 GH-101 integration/management/tests/acceptance/features.py. reports.py처럼 독립 --config server.json --chrome. 실제 mTLS 보고와 390px Chrome OIDC로 제한 사유, 다음 보고로 변경, 400/409 후 보존, 기존 형식 보고 뒤 제거, 범위 밖 접근 거부를 검증한다. 새 합성 시험 설정만 사용한다.
- 배포된 바이너리 실측과 전체 모듈 검색·필터는 이후 범위다. 저장된 값으로 기능을 활성화하지 않는다.

## 독립 검토 반영

W1은 integration/management/server/http.mjs의 reportBody 및 server.test.mjs도 소유한다. 기존 보고의 필드 검증과 크기 제한은 유지하고 유효한 features가 있는 경우에만 여섯 번째 필드로 받는다. 모듈별 제한 정보는 별도 전송 동의를 전제로 하는 시험용 설정이며 원격 제어를 실행하지 않는다.
