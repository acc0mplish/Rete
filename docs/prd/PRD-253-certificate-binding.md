# PRD-253 등록 세대별 기기 보고 인증서 근거 대조 (#56 #58 #59)

기기 보고를 수락하기 직전에 저장한 설치본과 인증서 기록이 여전히 일치하는지 확인한다. SQLite의 changes가 1이어도 이후 쓰기 중 만료 시각이 바뀌거나 관측 기록이 사라지면 전체 보고가 실패해야 한다. 조직 관리자 상세에서는 마지막 수락 보고의 세대와 순번을 함께 확인한다. 현재 신뢰·폐기·회전 성공을 추정하지 않는다. API·저장 형식·권한·개인 모드 불변.

- W1 integration/management/registry.mjs 단독. registry.report 트랜잭션 마지막 recheckRecovery 뒤 반환 직전 findBound.get으로 다시 읽은 설치본의 binding, generation, fingerprint, site, sequence, received_at이 기존 승인 결속과 이번 보고 값에 일치하는지 확인. reportCertificates.read로 같은 결속·순번·수신 시각 검증 및 정확한 expiresAt 일치, certificateExpiresAt undefined인 내부 보고는 반드시 null 확인. 불일치는 fail(503,'unavailable')로 롤백. 추가 로그·외부 호출 금지.
- W2 integration/management/report-certificate.test.mjs 단독. 실제 임시 SQLite에서 AFTER INSERT·UPDATE 후 삭제/다른 정상 만료 시각으로 변경, 이후 report_history INSERT 도중 인증서 변조, 내부 보고의 삭제 후 재삽입, 설치본 순번 변조를 검증. 이전 상세·인증서·보고 이력 보존 및 장애 제거 후 같은 순번 성공. 기존 테스트 유지.
- W3 client/src/components/management/{ReportCertificatePanel,DeviceDetail}.tsx 단독. 기존 선택 조회에서만 패널에 선택 props generation?:number, latest?:RecentReport, lastReportAt?:string|null 전달. 등록 세대는 device.enrollment?.generation, 최신은 recentReports?.[0]. 인증서가 있고 세대·순번이 양의 안전 정수, 수신 시각이 유효하고 세 곳 모두 일치할 때만 dl 첫 쌍 '등록 세대 · 보고 순번' 및 dd data-testid="report-certificate-binding"에 'N세대 · 순번 M' 표시. 그 외 인증서가 있으면 해당 dd '대조 불가', null은 미수집 유지. 기존 KLIC·조회 시각·비노출 경계 유지.
- W4 client/tests/management/reportCertificateBinding.test.ts 신규 단독. 기존 Vite SSR 패턴으로 W3 패널의 정상·미수집·잘못된 시각·순번·세대·누락·시간 불일치 검증. 실제 DeviceDetail 새로고침 중 및 미요청 시 부재 확인.
- W5 integration/management/README.md 단독. 관리자 기기 상세에서 세대·순번 대조 조건과 한계, 저장값 재검사 불일치 시 수락되지 않음 명시.
- 메인. 기존 코드에서 SQLite 저장 후 만료값 변경에 대한 실패 재현, 통합 서버 테스트와 320px 합성 OIDC·mTLS로 세대 교체·재시도·조회자 격리 확인. 운영 자격 증명 변경 금지.
